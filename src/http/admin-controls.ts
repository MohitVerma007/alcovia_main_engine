import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { getEnv } from '../config/env.js';
import { getDb, withTx, type Tx } from '../db/client.js';
import { DuplicateTrigger, NoActiveCro, startOnboardingTx, UnknownCro, resendParentLink } from '../domain/onboarding.js';
import { setAutomationPausedTx, resendApkLinkTx, resendFailedNotificationTx } from '../domain/admin-controls.js';
import { loadConfig, saveConfigKey } from '../domain/config.js';
import { contactsSchema } from '../lib/validate.js';
import { getClockInfo, advanceClock, resetClock, setClockTo } from '../lib/clock.js';
import { dbNow } from '../lib/clock.js';
import { getOrIssueLink } from '../domain/tokens.js';
import { recordAppLaunchedTx, recordFirstLoginTx } from '../domain/app-events.js';
import { escapeHtml, renderAdminPage } from '../admin-ui/html.js';
import { signedRawBody } from './stage1.js';
const csrfField = { _csrf: z.string().optional() };
const adminContactsSchema = contactsSchema.extend({
  student_phone: z.preprocess((value) => value === '' || value === undefined ? undefined : value, contactsSchema.shape.student_phone),
});
const idSchema = z.object({ id: z.string().uuid() }).strict();
const trialSchema = adminContactsSchema.extend({
  cro_id: z.preprocess((value) => value === '' || value === undefined ? undefined : value, z.string().uuid().optional()),
  idempotency_key: z.string().uuid(),
  ...csrfField,
}).strict();
const automationSchema = z.object({ action: z.enum(['pause', 'resume']), ...csrfField }).strict();
const bulkSchema = z.object({ action: z.enum(['pause', 'resume']), student_ids: z.string().min(1).max(8000), ...csrfField }).strict();
const clockSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('advance'), minutes: z.coerce.number().int().safe().min(1).max(525600), ...csrfField }).strict(),
  z.object({ action: z.literal('set'), at: z.string().min(16).max(32), ...csrfField }).strict(),
  z.object({ action: z.literal('reset'), ...csrfField }).strict(),
]);
const workerSchema = z.object({ action: z.literal('run'), ...csrfField }).strict();
const mockSchema = z.object({ channel: z.enum(['WHATSAPP', 'SMS', 'EMAIL']), mode: z.enum(['ok', 'temp_fail', 'unavailable', 'invalid', 'bounce']), ...csrfField }).strict();
const resendFailedSchema = z.object(csrfField).strict();
const simulatorPaymentSchema = adminContactsSchema.extend({
  event_id: z.string().trim().min(1).max(100),
  payment_id: z.string().trim().min(1).max(100),
  duplicate: z.enum(['yes', 'no']).optional(),
  ...csrfField,
}).strict();
const simulatorStudentSchema = z.object({ student_id: z.string().uuid(), ...csrfField }).strict();
const simulatorAnswerSchema = z.object({ student_id: z.string().uuid(), answer: z.string().min(1).max(4000), ...csrfField }).strict();

function actor(request: FastifyRequest): string {
  if (!request.adminUser) throw new Error('Admin session required');
  return `admin:${request.adminUser.id}`;
}
function simulatorsEnabled(): boolean {
  return (
    process.env.NODE_ENV !== 'production' ||
    process.env.ENABLE_ADMIN_SIMULATORS === 'true'
  );
}
function hiddenCsrf(request: FastifyRequest): string {
  return `<input type="hidden" name="_csrf" value="${escapeHtml(request.adminSession!.csrfToken)}">`;
}
function controlsPage(request: FastifyRequest, title: string, body: string, attentionCount = 0): string {
  return renderAdminPage({ title, body, admin: request.adminUser!, csrfToken: request.adminSession!.csrfToken, attentionCount, simulatorsEnabled: simulatorsEnabled() });
}
function redirectStudent(reply: FastifyReply, studentId: string, query = ''): void {
  void reply.code(303).redirect(`/admin/students/${encodeURIComponent(studentId)}${query}`);
}
function selected(value: string, option: string): string { return value === option ? ' selected' : ''; }

async function writeStudentEvent(studentId: string, event: string, adminActor: string, metadata: Record<string, unknown>): Promise<void> {
  await getDb()`INSERT INTO onboarding_events (student_id, event_type, from_status, to_status, actor, metadata)
    SELECT id, ${event}, status, status, ${adminActor}, ${getDb().json(metadata as Parameters<Tx['json']>[0])} FROM students WHERE id = ${studentId}`;
}

async function renderStudentOptions(): Promise<string> {
  const rows = await getDb()<{ id: string; name: string; status: string }[]>`SELECT id, name, status FROM students ORDER BY name, id`;
  return rows.map((row) => `<option value="${escapeHtml(row.id)}">${escapeHtml(row.name)} · ${escapeHtml(row.status)}</option>`).join('');
}

function simulatorUnavailable(request: FastifyRequest, reply: FastifyReply): boolean {
  if (simulatorsEnabled()) return false;
  void reply.code(404).type('text/html; charset=utf-8').send(controlsPage(request, 'Not found', '<h1>Not found</h1>'));
  return true;
}

export function registerAdminControlRoutes(app: FastifyInstance): void {
  app.get('/admin/trials', async (request, reply) => {
    try {
      const cros = await getDb()<{ id: string; name: string }[]>`SELECT id, name FROM cros WHERE active = TRUE ORDER BY name`;
      const key = randomUUID();
      const body = `<h1>Grant a trial</h1><p>Creates a trial student and its first onboarding messages. The embedded key makes repeat submissions safe.</p>
        <form class="filters" method="post" action="/admin/trials">${hiddenCsrf(request)}<input type="hidden" name="idempotency_key" value="${key}">
          <label>Student name<input name="student_name" required maxlength="200"></label><label>Student phone (optional)<input name="student_phone" type="tel"></label>
          <label>Parent name<input name="parent_name" required maxlength="200"></label><label>Parent phone<input name="parent_phone" type="tel" required></label>
          <label>Parent email<input name="parent_email" type="email" required></label><label>CRO<select name="cro_id"><option value="">Auto-assign</option>${cros.map((cro) => `<option value="${escapeHtml(cro.id)}">${escapeHtml(cro.name)}</option>`).join('')}</select></label>
          <button type="submit">Grant trial</button></form>`;
      return reply.type('text/html; charset=utf-8').send(controlsPage(request, 'Grant trial', body));
    } catch (error) {
      request.log.error({ err: error }, 'Trial form failed to load');
      return reply.code(500).send('Trial form is temporarily unavailable');
    }
  });

  app.post('/admin/trials', async (request, reply) => {
    const parsed = trialSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).type('text/html; charset=utf-8').send(controlsPage(request, 'Grant trial', `<h1>Grant a trial</h1><p role="alert">Invalid trial details: ${escapeHtml(parsed.error.issues.map((issue) => issue.message).join('; '))}</p><p><a href="/admin/trials">Return to form</a></p>`));
    const { idempotency_key: key, cro_id: croId, ...contacts } = parsed.data;
    const triggerKey = `trial:${key}`;
    try {
      const result = await withTx(async (tx) => {
        try {
          const created = await tx.savepoint((savepoint) => startOnboardingTx(savepoint, {
            trigger: { type: 'TRIAL', key: triggerKey }, contacts, croId, actor: actor(request), metadata: { idempotencyKey: key, source: 'admin_ui' },
          }));
          return { status: 'created' as const, studentId: created.studentId };
        } catch (error) {
          if (!(error instanceof DuplicateTrigger)) throw error;
          const [existing] = await tx<{ id: string }[]>`SELECT id FROM students WHERE trigger_key = ${triggerKey}`;
          if (!existing) throw error;
          return { status: 'already exists' as const, studentId: existing.id };
        }
      });
      const body = `<h1>Trial ${escapeHtml(result.status)}</h1><p><a href="/admin/students/${encodeURIComponent(result.studentId)}">Open student details</a></p><p><a href="/admin/trials">Grant another trial</a></p>`;
      return reply.type('text/html; charset=utf-8').send(controlsPage(request, 'Trial result', body));
    } catch (error) {
      if (error instanceof UnknownCro) return reply.code(400).type('text/html; charset=utf-8').send(controlsPage(request, 'Grant trial', `<h1>Grant a trial</h1><p role="alert">${escapeHtml(error.message)}</p>`));
      if (error instanceof NoActiveCro) return reply.code(503).send('No active CRO is available');
      request.log.error({ err: error }, 'Admin UI trial grant failed');
      return reply.code(500).send('Trial could not be created');
    }
  });

  app.post('/admin/students/:id/automation', async (request, reply) => {
    const params = idSchema.safeParse(request.params);
    const body = automationSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send('Invalid automation action');
    try {
      await withTx((tx) => setAutomationPausedTx(tx, params.data.id, body.data.action === 'pause', actor(request)));
      redirectStudent(reply, params.data.id);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Student not found:')) return reply.code(404).send('Student not found');
      request.log.error({ err: error }, 'Automation update failed');
      return reply.code(500).send('Automation could not be updated');
    }
  });

  app.post('/admin/students/bulk-automation', async (request, reply) => {
    const parsed = bulkSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send('Invalid bulk automation request');
    const ids = [...new Set(parsed.data.student_ids.split(',').filter(Boolean))];
    if (ids.length < 1 || ids.length > 50 || ids.some((id) => !z.string().uuid().safeParse(id).success)) return reply.code(400).send('Select between 1 and 50 students');
    try {
      await withTx(async (tx) => { for (const id of ids) await setAutomationPausedTx(tx, id, parsed.data.action === 'pause', actor(request)); });
      return reply.code(303).redirect('/admin');
    } catch (error) {
      request.log.error({ err: error }, 'Bulk automation update failed');
      return reply.code(500).send('Automation could not be updated');
    }
  });

  app.post('/admin/students/:id/resend-parent', async (request, reply) => {
    const params = idSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send('Student not found');
    try {
      await withTx((tx) => resendParentLink(tx, params.data.id, actor(request)));
      redirectStudent(reply, params.data.id, '?resend=parent');
    } catch (error) {
      if (error instanceof Error && error.message.includes('Student not found:')) return reply.code(404).send('Student not found');
      if (error instanceof Error && error.message.includes('only be resent')) return reply.code(409).send(escapeHtml(error.message));
      request.log.error({ err: error }, 'Parent link resend failed');
      return reply.code(500).send('Parent link could not be resent');
    }
  });

  app.post('/admin/students/:id/resend-apk', async (request, reply) => {
    const params = idSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send('Student not found');
    try {
      await withTx((tx) => resendApkLinkTx(tx, params.data.id, actor(request)));
      redirectStudent(reply, params.data.id, '?resend=apk');
    } catch (error) {
      if (error instanceof Error && error.message.includes('Student not found:')) return reply.code(404).send('Student not found');
      if (error instanceof Error && error.message.includes('only be resent')) return reply.code(409).send(escapeHtml(error.message));
      request.log.error({ err: error }, 'APK link resend failed');
      return reply.code(500).send('APK link could not be resent');
    }
  });

  app.post('/admin/notifications/:id/resend', async (request, reply) => {
    const params = idSchema.safeParse(request.params);
    const body = resendFailedSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send('Invalid resend request');
    try {
      const result = await withTx((tx) => resendFailedNotificationTx(tx, params.data.id, actor(request)));
      redirectStudent(reply, result.studentId, '?resend=failed');
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Notification not found:')) return reply.code(404).send('Notification not found');
      if (error instanceof Error && error.message.startsWith('Only FAILED')) return reply.code(409).send(escapeHtml(error.message));
      request.log.error({ err: error }, 'Failed notification resend failed');
      return reply.code(500).send('Notification could not be resent');
    }
  });

  app.get('/admin/controls', async (request, reply) => {
    try {
      const [clock, config] = await Promise.all([getClockInfo(getDb()), loadConfig(getDb())]);
      const ist = DateTime.fromJSDate(clock.virtualNow, { zone: 'utc' }).setZone('Asia/Kolkata');
      const body = `<h1>Controls</h1><section class="card"><h2>Virtual clock</h2><p>Current virtual time: <strong>${escapeHtml(ist.toFormat('yyyy-LL-dd HH:mm:ss ZZZZ'))}</strong></p>
        <form method="post" action="/admin/controls/clock" class="filters">${hiddenCsrf(request)}<button name="action" value="advance" formaction="/admin/controls/clock">Advance 1 hour</button><input type="hidden" name="minutes" value="60"></form>
        <form method="post" action="/admin/controls/clock" class="filters">${hiddenCsrf(request)}<input type="hidden" name="action" value="advance"><input type="hidden" name="minutes" value="240"><button>Advance 4 hours</button></form>
        <form method="post" action="/admin/controls/clock" class="filters">${hiddenCsrf(request)}<input type="hidden" name="action" value="advance"><input type="hidden" name="minutes" value="1440"><button>Advance 1 day</button></form>
        <form method="post" action="/admin/controls/clock" class="filters">${hiddenCsrf(request)}<input type="hidden" name="action" value="set"><label>Set time (IST)<input type="datetime-local" name="at" required></label><button>Set clock</button></form>
        <form method="post" action="/admin/controls/clock" class="filters">${hiddenCsrf(request)}<input type="hidden" name="action" value="reset"><button>Reset to real time</button></form></section>
        <section class="card"><h2>Worker</h2><form method="post" action="/admin/controls/worker">${hiddenCsrf(request)}<input type="hidden" name="action" value="run"><button>Run worker now</button></form></section>
        <section class="card"><h2>Mock providers</h2><p>Changes affect future notification delivery.</p>${(['WHATSAPP','SMS','EMAIL'] as const).map((channel) => {
          const choices = channel === 'EMAIL' ? ['ok','temp_fail','unavailable','bounce'] : ['ok','temp_fail','unavailable','invalid'];
          return `<form method="post" action="/admin/controls/mock" class="filters">${hiddenCsrf(request)}<strong>${channel}</strong><input type="hidden" name="channel" value="${channel}"><label>Mode<select name="mode">${choices.map((mode) => `<option value="${mode}"${selected(config.mockProvider[channel], mode)}>${mode}</option>`).join('')}</select></label><button>Save ${channel}</button></form>`;
        }).join('')}</section>`;
      return reply.type('text/html; charset=utf-8').send(controlsPage(request, 'Controls', body));
    } catch (error) {
      request.log.error({ err: error }, 'Controls page failed');
      return reply.code(500).send('Controls are temporarily unavailable');
    }
  });

  app.post('/admin/controls/clock', async (request, reply) => {
    const parsed = clockSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send('Invalid clock change');
    const db = getDb();
    if (parsed.data.action === 'advance') await advanceClock(db, parsed.data.minutes);
    else if (parsed.data.action === 'reset') await resetClock(db);
    else {
      const target = DateTime.fromISO(parsed.data.at, { zone: 'Asia/Kolkata' });
      if (!target.isValid || parsed.data.at.length < 16) return reply.code(400).send('Enter a valid date and time');
      await setClockTo(db, target.toJSDate());
    }
    return reply.code(303).redirect('/admin/controls');
  });

  app.post('/admin/controls/worker', async (request, reply) => {
    const parsed = workerSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send('Invalid worker action');
    try {
      const result = await (await import('../worker/tick.js')).runTick(getDb(), { workerId: `admin:${actor(request)}` });
      const body = `<h1>Worker completed</h1><p>${result.jobsProcessed} jobs and ${result.notificationsProcessed} notifications processed across ${result.rounds} rounds.</p><p><a href="/admin/controls">Back to controls</a></p>`;
      return reply.type('text/html; charset=utf-8').send(controlsPage(request, 'Worker result', body));
    } catch (error) {
      request.log.error({ err: error }, 'Admin worker tick failed');
      return reply.code(500).send('Worker tick failed');
    }
  });

  app.post('/admin/controls/mock', async (request, reply) => {
    const parsed = mockSchema.safeParse(request.body);
    if (!parsed.success || (parsed.success && parsed.data.channel === 'EMAIL' && parsed.data.mode === 'invalid')
      || (parsed.success && parsed.data.channel !== 'EMAIL' && parsed.data.mode === 'bounce')) return reply.code(400).send('Invalid mock provider mode for channel');
    const config = await loadConfig(getDb());
    await saveConfigKey(getDb(), 'mock_provider', { ...config.mockProvider, [parsed.data.channel]: parsed.data.mode });
    return reply.code(303).redirect('/admin/controls');
  });

  app.get('/admin/simulators', async (request, reply) => {
    if (simulatorUnavailable(request, reply)) return;
    try {
      const students = await renderStudentOptions();
      const body = `<h1>Simulators</h1><p>Development helpers call the same application routes and domain operations as real events.</p>
        <section class="card"><h2>Mock payment</h2><form method="post" action="/admin/simulators/payment" class="filters">${hiddenCsrf(request)}<label>Student name<input name="student_name" required></label><label>Student phone<input name="student_phone"></label><label>Parent name<input name="parent_name" required></label><label>Parent phone<input name="parent_phone" required></label><label>Parent email<input name="parent_email" type="email" required></label><label>Payment ID<input name="payment_id" value="pay-${randomUUID()}" required></label><label>Event ID<input name="event_id" value="evt-${randomUUID()}" required></label><label><input type="checkbox" name="duplicate" value="yes"> Send duplicate</label><button>Send signed mock payment</button></form></section>
        <section class="card"><h2>Student actions</h2><form method="post" action="/admin/simulators/parent-link" class="filters">${hiddenCsrf(request)}<label>Student<select name="student_id" required>${students}</select></label><button>Open parent form link</button></form>
        <form method="post" action="/admin/simulators/app-launch" class="filters">${hiddenCsrf(request)}<label>Student<select name="student_id" required>${students}</select></label><button>App: launch</button></form>
        <form method="post" action="/admin/simulators/first-login" class="filters">${hiddenCsrf(request)}<label>Student<select name="student_id" required>${students}</select></label><button>App: first login</button></form>
        <form method="get" action="/admin/simulators/question" class="filters"><label>Student<select name="student_id" required>${students}</select></label><button>Answer next question</button></form></section>`;
      return reply.type('text/html; charset=utf-8').send(controlsPage(request, 'Simulators', body));
    } catch (error) {
      request.log.error({ err: error }, 'Simulator page failed');
      return reply.code(500).send('Simulators are temporarily unavailable');
    }
  });

  app.post('/admin/simulators/payment', async (request, reply) => {
    if (simulatorUnavailable(request, reply)) return;
    const parsed = simulatorPaymentSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send('Invalid mock payment request');
    try {
      const env = getEnv();
      const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: parsed.data.payment_id, notes: {
        student_name: parsed.data.student_name, student_phone: parsed.data.student_phone,
        parent_name: parsed.data.parent_name, parent_phone: parsed.data.parent_phone, parent_email: parsed.data.parent_email,
      } } } } });
      const callWebhook = () => request.server.inject({ method: 'POST', url: '/api/webhooks/payment', headers: {
        'content-type': 'application/json', 'x-razorpay-event-id': parsed.data.event_id,
        'x-razorpay-signature': signedRawBody(raw, env.PAYMENT_WEBHOOK_SECRET),
      }, payload: raw });
      const first = await callWebhook();
      let duplicate = null;
      if (parsed.data.duplicate === 'yes') duplicate = await callWebhook();
      const result = first.json<{ studentId?: string; status?: string }>();
      if (result.studentId) await writeStudentEvent(result.studentId, 'SIMULATED_PAYMENT', actor(request), { eventId: parsed.data.event_id, duplicate: Boolean(duplicate) });
      const body = `<h1>Mock payment ${escapeHtml(result.status ?? 'sent')}</h1><p>Webhook response: ${first.statusCode}; duplicate response: ${duplicate?.statusCode ?? 'not requested'}.</p>${result.studentId ? `<p><a href="/admin/students/${encodeURIComponent(result.studentId)}">Open simulated student</a></p>` : `<pre>${escapeHtml(first.body)}</pre>`}`;
      return reply.type('text/html; charset=utf-8').send(controlsPage(request, 'Mock payment result', body));
    } catch (error) {
      request.log.error({ err: error }, 'Mock payment simulation failed');
      return reply.code(500).send('Mock payment failed');
    }
  });

  app.post('/admin/simulators/parent-link', async (request, reply) => {
    if (simulatorUnavailable(request, reply)) return;
    const parsed = simulatorStudentSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send('Invalid student');
    try {
      const link = await withTx(async (tx) => {
        const [student] = await tx<{ status: string }[]>`SELECT status FROM students WHERE id=${parsed.data.student_id} FOR UPDATE`;
        if (!student) return null;
        if (student.status !== 'PARENT_FORM_PENDING') throw new Error('Parent form is only available during PARENT_FORM_PENDING');
        const config = await loadConfig(tx);
        const value = await getOrIssueLink(tx, parsed.data.student_id, config, await dbNow(tx));
        await tx`INSERT INTO onboarding_events (student_id, event_type, from_status, to_status, actor, metadata)
          VALUES (${parsed.data.student_id}, 'SIM_PARENT_LINK_OPENED', ${student.status}, ${student.status}, ${actor(request)}, '{}'::jsonb)`;
        return value;
      });
      if (!link) return reply.code(404).send('Student not found');
      return reply.code(303).redirect(link);
    } catch (error) {
      if (error instanceof Error && error.message.includes('only available')) return reply.code(409).send(escapeHtml(error.message));
      request.log.error({ err: error }, 'Parent form simulation failed');
      return reply.code(500).send('Parent form could not be opened');
    }
  });

  app.post('/admin/simulators/app-launch', async (request, reply) => {
    if (simulatorUnavailable(request, reply)) return;
    const parsed = simulatorStudentSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send('Invalid student');
    try {
      const result = await withTx((tx) => recordAppLaunchedTx(tx, parsed.data.student_id, actor(request)));
      if (!result.studentExists) return reply.code(404).send('Student not found');
      redirectStudent(reply, parsed.data.student_id, '?simulated=launch');
    } catch (error) {
      request.log.error({ err: error }, 'App launch simulation failed');
      return reply.code(500).send('App launch could not be recorded');
    }
  });

  app.post('/admin/simulators/first-login', async (request, reply) => {
    if (simulatorUnavailable(request, reply)) return;
    const parsed = simulatorStudentSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send('Invalid student');
    try {
      const result = await withTx((tx) => recordFirstLoginTx(tx, parsed.data.student_id, actor(request)));
      if (!result.studentExists) return reply.code(404).send('Student not found');
      redirectStudent(reply, parsed.data.student_id, '?simulated=first-login');
    } catch (error) {
      request.log.error({ err: error }, 'First login simulation failed');
      return reply.code(500).send('First login could not be recorded');
    }
  });

  app.get('/admin/simulators/question', async (request, reply) => {
    if (simulatorUnavailable(request, reply)) return;
    const parsed = simulatorStudentSchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send('Invalid student');
    try {
      const studentId = parsed.data.student_id;
      const [student] = await getDb()<{ name: string; status: string }[]>`SELECT name, status FROM students WHERE id=${studentId}`;
      if (!student) return reply.code(404).send('Student not found');
      const result = await request.server.inject({ method: 'GET', url: `/api/app/questions/next?student_id=${encodeURIComponent(studentId)}`, headers: { 'x-app-key': getEnv().APP_API_KEY } });
      const step = result.json<{ done?: boolean; question?: { key: string; text: string; answer_type: string; options: unknown[] }; summary?: unknown; error?: string }>();
      const question = step.question;
      const firstOption = question?.options?.[0];
      const firstValue = firstOption && typeof firstOption === 'object' && 'value' in firstOption ? (firstOption as { value: unknown }).value : undefined;
      const defaultAnswer = firstValue === undefined ? '""' : JSON.stringify(question?.answer_type === 'MULTI_CHOICE' ? [firstValue] : firstValue);
      const body = `<h1>Answer next question</h1><p>${escapeHtml(student.name)} · ${escapeHtml(student.status)}</p>${question
        ? `<section class="card"><h2>${escapeHtml(question.text)}</h2><p>Question key: ${escapeHtml(question.key)} · ${escapeHtml(question.answer_type)}</p><pre>${escapeHtml(JSON.stringify(question.options, null, 2))}</pre><form method="post" action="/admin/simulators/answer" class="filters">${hiddenCsrf(request)}<input type="hidden" name="student_id" value="${escapeHtml(studentId)}"><label>Answer (JSON)<input name="answer" value="${escapeHtml(defaultAnswer)}" required></label><button>Submit answer</button></form></section>`
        : `<p>${escapeHtml(step.error ?? (step.done ? 'Question tree is complete.' : 'No next question is available.'))}</p>`}<p><a href="/admin/simulators">Back to simulators</a></p>`;
      return reply.type('text/html; charset=utf-8').send(controlsPage(request, 'Answer next question', body));
    } catch (error) {
      request.log.error({ err: error }, 'Next-question simulator failed');
      return reply.code(500).send('Next question could not be loaded');
    }
  });

  app.post('/admin/simulators/answer', async (request, reply) => {
    if (simulatorUnavailable(request, reply)) return;
    const parsed = simulatorAnswerSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send('Invalid answer');
    let answer: unknown;
    try { answer = JSON.parse(parsed.data.answer); } catch { return reply.code(400).send('Answer must be valid JSON'); }
    try {
      const studentId = parsed.data.student_id;
      const next = await request.server.inject({ method: 'GET', url: `/api/app/questions/next?student_id=${encodeURIComponent(studentId)}`, headers: { 'x-app-key': getEnv().APP_API_KEY } });
      const nextBody = next.json<{ question?: { key: string }; error?: string }>();
      if (!nextBody.question) return reply.code(409).send(escapeHtml(nextBody.error ?? 'No next question is available'));
      const result = await request.server.inject({ method: 'POST', url: '/api/app/questions/answer', headers: { 'x-app-key': getEnv().APP_API_KEY }, payload: { student_id: studentId, question_key: nextBody.question.key, answer } });
      if (result.statusCode < 300) await writeStudentEvent(studentId, 'SIMULATED_ANSWER', actor(request), { questionKey: nextBody.question.key });
      const body = `<h1>Answer result</h1><pre>${escapeHtml(result.body)}</pre><p><a href="/admin/simulators/question?student_id=${encodeURIComponent(studentId)}">Answer next question</a></p>`;
      return reply.type('text/html; charset=utf-8').send(controlsPage(request, 'Answer result', body));
    } catch (error) {
      request.log.error({ err: error }, 'Question answer simulation failed');
      return reply.code(500).send('Answer could not be submitted');
    }
  });
}
