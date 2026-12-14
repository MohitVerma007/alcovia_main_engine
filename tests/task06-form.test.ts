import { afterAll, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { DateTime } from 'luxon';
import { buildApp } from '../src/server.js';
import { getDb, withTx } from '../src/db/client.js';
import { getEnv } from '../src/config/env.js';
import { resendParentLink } from '../src/domain/onboarding.js';
import { claimJobs } from '../src/domain/jobs/engine.js';
import { advanceClock, setClockTo } from '../src/lib/clock.js';

const app = buildApp();
const db = getDb();
const paymentNotes = {
  student_name: 'Form Student',
  student_phone: '9876500011',
  parent_name: 'Form Parent',
  parent_phone: '9876500012',
  parent_email: 'form-parent@example.test',
};
const form = {
  parent_name: 'Confirmed Parent',
  parent_phone: '9876500012',
  parent_email: 'CONFIRMED@example.test',
  data: { school: 'North School', learning_goal: 'Practice daily' },
};

async function pay(eventId = 'evt_form', paymentId = 'pay_form', includeStudentPhone = true): Promise<string> {
  const body = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: { id: paymentId, notes: includeStudentPhone ? paymentNotes : { ...paymentNotes, student_phone: undefined } } } },
  });
  const signature = createHmac('sha256', getEnv().PAYMENT_WEBHOOK_SECRET).update(body).digest('hex');
  const response = await app.inject({
    method: 'POST', url: '/api/webhooks/payment', payload: body,
    headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature, 'x-razorpay-event-id': eventId },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ studentId: string }>().studentId;
}

async function tokenFor(studentId: string): Promise<string> {
  const [notification] = await db<{ body: string }[]>`
    SELECT body FROM notifications WHERE student_id = ${studentId} AND template_key = 'PARENT_FORM_LINK'
      AND recipient_role = 'PARENT' AND channel = 'WHATSAPP'
  `;
  const match = notification?.body.match(/https?:\/\/[^\s]+\/parent\/([A-Za-z0-9_-]{43})/);
  if (!match?.[1]) throw new Error('Parent form link was not found');
  return match[1];
}

async function submit(token: string, body: unknown = form) {
  return app.inject({
    method: 'POST', url: `/api/parent/${token}/submit`,
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify(body),
  });
}

async function setTestTime(): Promise<void> {
  await setClockTo(db, DateTime.fromISO('2026-12-14T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
}

describe('parent form submission and APK delivery', () => {
  it('consumes the token, transitions, records confirmations, cancels form reminders and queues APK messages', async () => {
    await setTestTime();
    const studentId = await pay();
    const token = await tokenFor(studentId);
    const response = await submit(token, { ...form, student_phone: '9876500099', school_or_grade: 'Grade 8' });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({ status: 'submitted' });

    const [student] = await db<{ status: string; phone: string | null; form_submitted_at: Date; status_changed_at: Date }[]>`
      SELECT status, phone, form_submitted_at, status_changed_at FROM students WHERE id = ${studentId}
    `;
    expect(student).toMatchObject({ status: 'APP_INSTALL_PENDING', phone: '+919876500099' });
    expect(student?.form_submitted_at).toBeInstanceOf(Date);
    expect(student?.status_changed_at).toBeInstanceOf(Date);
    const [tokenRow] = await db<{ used_at: Date | null }[]>`
      SELECT used_at FROM onboarding_tokens WHERE student_id = ${studentId}
    `;
    expect(tokenRow?.used_at).toBeInstanceOf(Date);
    const events = await db<{ event_type: string; from_status: string | null; to_status: string }[]>`
      SELECT event_type, from_status, to_status FROM onboarding_events WHERE student_id = ${studentId} ORDER BY id
    `;
    expect(events.at(-1)).toEqual({ event_type: 'FORM_SUBMITTED', from_status: 'PARENT_FORM_PENDING', to_status: 'APP_INSTALL_PENDING' });
    const [submission] = await db<{ student_phone: string; data: Record<string, unknown> }[]>`
      SELECT student_phone, data FROM parent_form_submissions WHERE student_id = ${studentId}
    `;
    expect(submission).toEqual({
      student_phone: '+919876500099',
      data: {
        school_or_grade: 'Grade 8', school: 'North School', learning_goal: 'Practice daily',
        parent_name: 'Confirmed Parent', parent_phone: '+919876500012', parent_email: 'confirmed@example.test',
      },
    });
    const appMessages = await db<{ recipient_role: string; channel: string; recipient: string; body: string }[]>`
      SELECT recipient_role, channel, recipient, body FROM notifications
       WHERE student_id = ${studentId} AND template_key = 'APP_LINK' ORDER BY recipient_role, channel
    `;
    expect(appMessages).toHaveLength(3);
    expect(appMessages.map(({ recipient_role, channel }) => `${recipient_role}:${channel}`)).toEqual([
      'PARENT:EMAIL', 'PARENT:WHATSAPP', 'STUDENT:WHATSAPP',
    ]);
    expect(appMessages.every(({ body }) => body.includes(getEnv().APK_URL))).toBe(true);
    const croMessages = await db<{ channel: string; body: string }[]>`
      SELECT channel, body FROM notifications WHERE student_id = ${studentId} AND template_key = 'CRO_FORM_COMPLETED'
    `;
    expect(croMessages).toHaveLength(2);
    expect(croMessages.every(({ body }) => body.includes('Form Student'))).toBe(true);
    const [formReminder] = await db<{ status: string }[]>`
      SELECT status FROM scheduled_jobs WHERE student_id = ${studentId} AND job_type = 'PARENT_FORM_REMINDER'
    `;
    expect(formReminder?.status).toBe('CANCELLED');
    const [appReminder] = await db<{ job_type: string; sequence_no: number; payload: { stages: string[] } }[]>`
      SELECT job_type, sequence_no, payload FROM scheduled_jobs WHERE student_id = ${studentId} AND job_type = 'APP_INSTALL_REMINDER'
    `;
    expect(appReminder).toEqual({
      job_type: 'APP_INSTALL_REMINDER', sequence_no: 1,
      payload: { stages: ['APP_INSTALL_PENDING', 'APP_INSTALLED'] },
    });
  });

  it('submits the HTML form and shows a thank-you page; no student message is queued without a number', async () => {
    await setTestTime();
    const studentId = await pay('evt_html_form', 'pay_html_form', false);
    const token = await tokenFor(studentId);
    const payload = new URLSearchParams({
      parent_name: 'HTML Parent', parent_phone: '9876500012', parent_email: 'html@example.test',
      school_or_grade: 'Grade 7', notes: 'Likes science', student_phone: '',
    }).toString();
    const response = await app.inject({
      method: 'POST', url: `/api/parent/${token}/submit`, payload,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(response.statusCode).toBe(201);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.body).toContain('Thank you');
    expect(response.body).not.toContain('html@example.test');
    const students = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notifications WHERE student_id = ${studentId}
        AND template_key = 'APP_LINK' AND recipient_role = 'STUDENT'
    `;
    expect(students[0]?.count).toBe(0);
  });

  it('makes repeated and concurrent submits idempotent with one transition and one APK message set', async () => {
    await setTestTime();
    const studentId = await pay('evt_concurrent_form', 'pay_concurrent_form');
    const token = await tokenFor(studentId);
    const responses = await Promise.all(Array.from({ length: 10 }, () => submit(token, { ...form, student_phone: '9876500033' })));
    expect(responses.some(({ statusCode }) => statusCode === 201)).toBe(true);
    expect(responses.every(({ statusCode }) => [200, 201, 409, 410].includes(statusCode))).toBe(true);
    const [submissionCount] = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM parent_form_submissions WHERE student_id = ${studentId}
    `;
    const eventRows = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM onboarding_events WHERE student_id = ${studentId} AND event_type = 'FORM_SUBMITTED'
    `;
    const appRows = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notifications WHERE student_id = ${studentId} AND template_key = 'APP_LINK'
    `;
    expect(submissionCount?.count).toBe(1);
    expect(eventRows[0]?.count).toBe(1);
    expect(appRows[0]?.count).toBe(3);
    const replay = await submit(token);
    expect([200, 410]).toContain(replay.statusCode);
    expect((await db<{ count: number }[]>`SELECT count(*)::int AS count FROM notifications WHERE student_id = ${studentId} AND template_key = 'APP_LINK'`)[0]?.count).toBe(3);
  });

  it('returns 410 for expired and revoked tokens without changing state', async () => {
    await setTestTime();
    const expiredStudent = await pay('evt_expired_form', 'pay_expired_form');
    const expiredToken = await tokenFor(expiredStudent);
    await advanceClock(db, 73 * 60);
    const expired = await submit(expiredToken);
    expect(expired.statusCode).toBe(410);
    const [unchanged] = await db<{ status: string; form_submitted_at: Date | null }[]>`
      SELECT status, form_submitted_at FROM students WHERE id = ${expiredStudent}
    `;
    expect(unchanged).toEqual({ status: 'PARENT_FORM_PENDING', form_submitted_at: null });

    const revokedStudent = await pay('evt_revoked_form', 'pay_revoked_form');
    const revokedToken = await tokenFor(revokedStudent);
    await withTx((tx) => resendParentLink(tx, revokedStudent, 'admin:test'));
    expect((await submit(revokedToken)).statusCode).toBe(410);
    const [stillPending] = await db<{ status: string }[]>`SELECT status FROM students WHERE id = ${revokedStudent}`;
    expect(stillPending?.status).toBe('PARENT_FORM_PENDING');
  });

  it('does not leak or modify another student and returns 404 for unknown tokens', async () => {
    await setTestTime();
    const firstStudent = await pay('evt_isolation_a', 'pay_isolation_a');
    const secondStudent = await pay('evt_isolation_b', 'pay_isolation_b');
    const token = await tokenFor(firstStudent);
    const response = await submit(token, { ...form, data: { unrelated: 'second-student-secret' } });
    expect(response.statusCode).toBe(201);
    expect(response.body).not.toContain('second-student-secret');
    const [other] = await db<{ status: string; form_submitted_at: Date | null }[]>`
      SELECT status, form_submitted_at FROM students WHERE id = ${secondStudent}
    `;
    expect(other).toEqual({ status: 'PARENT_FORM_PENDING', form_submitted_at: null });
    expect((await submit('a'.repeat(43))).statusCode).toBe(404);
  });

  it('accepts a paused parent submission but defers the app reminder until resumed', async () => {
    await setTestTime();
    const studentId = await pay('evt_paused_form', 'pay_paused_form');
    const token = await tokenFor(studentId);
    await db`UPDATE students SET automation_paused = TRUE WHERE id = ${studentId}`;
    expect((await submit(token)).statusCode).toBe(201);
    const [student] = await db<{ status: string; automation_paused: boolean }[]>`
      SELECT status, automation_paused FROM students WHERE id = ${studentId}
    `;
    expect(student).toEqual({ status: 'APP_INSTALL_PENDING', automation_paused: true });
    await advanceClock(db, 241);
    expect(await claimJobs(db, 'paused-app-worker')).toEqual([]);
    const [reminder] = await db<{ status: string }[]>`
      SELECT status FROM scheduled_jobs WHERE student_id = ${studentId} AND job_type = 'APP_INSTALL_REMINDER'
    `;
    expect(reminder?.status).toBe('PENDING');
    await db`UPDATE students SET automation_paused = FALSE WHERE id = ${studentId}`;
    expect((await claimJobs(db, 'resumed-app-worker'))[0]?.jobType).toBe('APP_INSTALL_REMINDER');
  });

  it('rate limits form submissions by IP', async () => {
    await setTestTime();
    const studentId = await pay('evt_rate_form', 'pay_rate_form');
    const token = await tokenFor(studentId);
    const responses = await Promise.all(Array.from({ length: 35 }, () => submit(token, { invalid: 'body' })));
    expect(responses.some(({ statusCode }) => statusCode === 429)).toBe(true);
  });
});

afterAll(async () => {
  await app.close();
});
