import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DateTime } from 'luxon';
import { getEnv } from '../src/config/env.js';
import { closeDb, getDb } from '../src/db/client.js';
import { loadConfig, saveConfigKey } from '../src/domain/config.js';

type Json = Record<string, unknown>;
const env = getEnv();
const baseUrl = process.env.DEMO_BASE_URL ?? env.APP_BASE_URL;

function say(message: string): void { console.log(`\n[demo] ${message}`); }

async function request(path: string, init: RequestInit = {}, expected: number | number[] = 200): Promise<Response> {
  const response = await fetch(new URL(path, baseUrl), init);
  const accepted = Array.isArray(expected) ? expected : [expected];
  if (!accepted.includes(response.status)) {
    const body = await response.text();
    throw new Error(`${init.method ?? 'GET'} ${path} returned ${response.status}: ${body}`);
  }
  return response;
}

async function postJson(path: string, body: unknown, headers: Record<string, string> = {}, expected: number | number[] = 200): Promise<Json> {
  const response = await request(path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  }, expected);
  return await response.json() as Json;
}

async function setClock(value: string): Promise<void> {
  await postJson('/api/admin/clock', { set_to: value }, { authorization: `Bearer ${env.ADMIN_API_KEY}` });
}

async function tick(): Promise<void> {
  await postJson('/api/worker/tick', {}, { authorization: `Bearer ${env.ADMIN_API_KEY}` });
}

async function resetDatabase(): Promise<void> {
  if (process.env.ALLOW_DEMO_RESET !== 'true') {
    throw new Error('Refusing to reset the database. Set ALLOW_DEMO_RESET=true to confirm this destructive demo reset.');
  }
  if (process.env.NODE_ENV === 'production') throw new Error('Refusing to run the destructive demo in production.');
  const dbUrl = new URL(env.DATABASE_URL);
  console.log(`[demo] Resetting database ${dbUrl.host}${dbUrl.pathname} because ALLOW_DEMO_RESET=true.`);
  execFileSync(process.execPath, ['--import', 'tsx', 'scripts/db-reset.ts'], { stdio: 'inherit', env: process.env });
}

async function runDemo(): Promise<void> {
  if (process.env.ALLOW_DEMO_RESET !== 'true') {
    throw new Error('Set ALLOW_DEMO_RESET=true only when the configured database may be reset.');
  }
  await request('/healthz');
  await resetDatabase();
  await setClock('2026-12-15T18:00:00+05:30');

  const paymentId = `pay-demo-${randomUUID()}`;
  const eventId = `evt-demo-${randomUUID()}`;
  const paymentBody = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: {
    id: paymentId,
    notes: {
      student_name: 'Aarav Sharma', student_phone: '9876500001', parent_name: 'Meera Sharma',
      parent_phone: '9876500002', parent_email: 'meera@example.test',
    },
  } } } });
  const signature = createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET).update(paymentBody).digest('hex');
  const payment = await request('/api/webhooks/payment', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-event-id': eventId, 'x-razorpay-signature': signature }, body: paymentBody,
  }, 201).then((response) => response.json() as Promise<Json>);
  const studentId = String(payment.studentId);
  if (!studentId) throw new Error('Payment webhook did not return a student id');
  say('Fresh signed payment created Aarav Sharma in the onboarding pipeline.');

  await tick();
  const db = getDb();
  const [parentLink] = await db<{ id: string; status: string }[]>`
    SELECT id,status FROM notifications WHERE student_id=${studentId} AND template_key='PARENT_FORM_LINK' AND recipient_role='PARENT' AND channel='WHATSAPP' ORDER BY created_at LIMIT 1
  `;
  if (!parentLink) throw new Error('Parent form link was not enqueued');
  if (parentLink.status !== 'DELIVERED') throw new Error(`Initial parent link is ${parentLink.status}, expected DELIVERED`);
  say('Initial parent link is visible in the notification outbox and delivered by the mock provider.');

  const [reminder] = await db<{ runAt: Date; originalDueAt: Date }[]>`
    SELECT run_at AS "runAt",original_due_at AS "originalDueAt" FROM scheduled_jobs
     WHERE student_id=${studentId} AND job_type='PARENT_FORM_REMINDER' ORDER BY sequence_no LIMIT 1
  `;
  if (!reminder) throw new Error('First parent reminder job missing');
  const originalLocal = DateTime.fromJSDate(reminder.originalDueAt, { zone: 'utc' }).setZone('Asia/Kolkata').toFormat('yyyy-LL-dd HH:mm');
  const shiftedLocal = DateTime.fromJSDate(reminder.runAt, { zone: 'utc' }).setZone('Asia/Kolkata').toFormat('yyyy-LL-dd HH:mm');
  if (originalLocal !== '2026-12-15 22:00' || shiftedLocal !== '2026-12-16 08:00') {
    throw new Error(`Reminder due-time mismatch: original=${originalLocal}, scheduled=${shiftedLocal}`);
  }
  say('The reminder due at 22:00 IST was pushed to 08:00 IST the next morning.');

  const config = await loadConfig(db);
  await saveConfigKey(db, 'mock_provider', { ...config.mockProvider, WHATSAPP: 'unavailable', SMS: 'ok' });
  await setClock('2026-12-16T08:00:00+05:30');
  await tick();
  const fallbackRows = await db<{ channel: string; status: string; fallbackOf: string | null }[]>`
    SELECT channel,status,fallback_of AS "fallbackOf" FROM notifications
     WHERE student_id=${studentId} AND template_key='PARENT_FORM_REMINDER' AND recipient_role='PARENT'
     ORDER BY created_at,id
  `;
  if (!fallbackRows.some((row) => row.channel === 'WHATSAPP' && row.status === 'FAILED')
    || !fallbackRows.some((row) => row.channel === 'SMS' && row.status === 'DELIVERED' && row.fallbackOf)) {
    throw new Error('WhatsApp failure did not produce a delivered SMS fallback');
  }
  say('The configured WhatsApp failure was visible, and the reminder fell back to SMS.');

  const duplicate = await request('/api/webhooks/payment', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-event-id': eventId, 'x-razorpay-signature': signature }, body: paymentBody,
  }, 200).then((response) => response.json() as Promise<Json>);
  if (duplicate.status !== 'duplicate') throw new Error('Duplicate webhook was not acknowledged as a duplicate');
  say('Replaying the signed payment webhook was idempotently ignored.');

  const [tokenRow] = await db<{ id: string }[]>`
    SELECT id FROM onboarding_tokens WHERE student_id=${studentId} AND used_at IS NULL AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1
  `;
  if (!tokenRow) throw new Error('Live onboarding token missing');
  const { deriveLink } = await import('../src/domain/tokens.js');
  const parentPath = new URL(deriveLink(tokenRow.id)).pathname;
  const form = await postJson(`/api${parentPath}/submit`, {
    parent_name: 'Meera Sharma', parent_phone: '+919876500002', parent_email: 'meera@example.test',
    student_phone: '+919876500001', data: { school_or_grade: 'Grade 8' },
  }, {}, 201);
  if (form.status !== 'submitted') throw new Error('Parent form submission did not complete');
  await tick();
  const [apk] = await db<{ status: string }[]>`
    SELECT status FROM notifications WHERE student_id=${studentId} AND template_key='APP_LINK' AND recipient_role='PARENT' AND status='DELIVERED' ORDER BY created_at LIMIT 1
  `;
  if (!apk) throw new Error('APK link was not delivered after form submission');
  say('Parent form was submitted and the APK link was sent.');

  const appHeaders = { 'x-app-key': env.APP_API_KEY };
  await postJson('/api/app/ping', { student_id: studentId }, appHeaders);
  await postJson('/api/app/first-login', { student_id: studentId }, appHeaders);
  say('App launch and first login moved the student into adaptive questions.');

  const answers: Record<string, unknown> = {
    preparing_for_exam: 'no', interest_area: 'art', daily_study_hours: 2, learning_style: 'visual', goals: 'Build confidence',
  };
  let complete = false;
  for (let step = 0; step < 10; step += 1) {
    const nextResponse = await request(`/api/app/questions/next?student_id=${encodeURIComponent(studentId)}`, { headers: appHeaders });
    const next = await nextResponse.json() as Json;
    if (next.done === true) { complete = true; break; }
    const question = next.question as { key?: string } | undefined;
    const key = question?.key;
    if (!key || !Object.hasOwn(answers, key)) throw new Error(`Unexpected question in demo path: ${String(key)}`);
    const answer = await postJson('/api/app/questions/answer', { student_id: studentId, question_key: key, answer: answers[key] }, appHeaders);
    if (answer.done === true) { complete = true; break; }
  }
  if (!complete) throw new Error('Question flow did not complete within 10 steps');
  const [student] = await db<{ status: string }[]>`SELECT status FROM students WHERE id=${studentId}`;
  if (student?.status !== 'ONBOARDED') throw new Error(`Expected ONBOARDED, received ${student?.status ?? 'missing student'}`);
  say('Exam = no followed the interest path; the student completed onboarding.');
  console.log('\n[demo] Acceptance flow complete.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDemo().catch((error: unknown) => {
    console.error('[demo] Failed:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }).finally(() => closeDb());
}
