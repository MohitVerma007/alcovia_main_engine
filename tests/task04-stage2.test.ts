import { afterAll, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { DateTime } from 'luxon';
import { buildApp } from '../src/server.js';
import { getDb, withTx } from '../src/db/client.js';
import { getEnv } from '../src/config/env.js';
import { loadConfig, saveConfigKey } from '../src/domain/config.js';
import { startOnboardingTx, resendParentLink } from '../src/domain/onboarding.js';
import { contactsSchema } from '../src/lib/validate.js';
import { setClockTo } from '../src/lib/clock.js';

const app = buildApp();
const db = getDb();
const notes = {
  student_name: 'Kavya Student',
  student_phone: '9876500001',
  parent_name: 'Meera Parent',
  parent_phone: '9876500002',
  parent_email: 'meera@example.test',
};

async function payment(eventId = 'evt_stage2', paymentId = 'pay_stage2') {
  const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: paymentId, notes } } } });
  const signature = createHmac('sha256', getEnv().PAYMENT_WEBHOOK_SECRET).update(body).digest('hex');
  return app.inject({
    method: 'POST', url: '/api/webhooks/payment', payload: body,
    headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature, 'x-razorpay-event-id': eventId },
  });
}

async function createTrial(studentName = notes.student_name): Promise<string> {
  const response = await app.inject({
    method: 'POST', url: '/api/admin/trials',
    headers: { authorization: `Bearer ${getEnv().ADMIN_API_KEY}`, 'idempotency-key': `stage2-${studentName}-key` },
    payload: { ...notes, student_name: studentName },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ studentId: string }>().studentId;
}

async function counts(): Promise<{ students: number; paymentEvents: number; tokens: number; notifications: number; jobs: number }> {
  const [row] = await db<{ students: number; paymentEvents: number; tokens: number; notifications: number; jobs: number }[]>`
    SELECT
      (SELECT count(*)::int FROM students) AS students,
      (SELECT count(*)::int FROM payment_events) AS "paymentEvents",
      (SELECT count(*)::int FROM onboarding_tokens) AS tokens,
      (SELECT count(*)::int FROM notifications) AS notifications,
      (SELECT count(*)::int FROM scheduled_jobs) AS jobs
  `;
  if (!row) throw new Error('Count query returned no row');
  return row;
}

describe('Task 04 Stage 2 wiring', () => {
  it('creates one token, four channel notifications, and the first reminder atomically', async () => {
    await setClockTo(db, DateTime.fromISO('2026-12-14T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const response = await payment();
    expect(response.statusCode).toBe(201);
    const studentId = response.json<{ studentId: string }>().studentId;
    const tokens = await db<{ id: string }[]>`SELECT id FROM onboarding_tokens WHERE student_id = ${studentId}`;
    const notifications = await db<{ recipient_role: string; channel: string; body: string }[]>`
      SELECT recipient_role, channel, body FROM notifications WHERE student_id = ${studentId}
      ORDER BY recipient_role, channel
    `;
    const jobs = await db<{ job_type: string; sequence_no: number; original_due_at: Date; run_at: Date }[]>`
      SELECT job_type, sequence_no, original_due_at, run_at FROM scheduled_jobs WHERE student_id = ${studentId}
    `;
    expect(tokens).toHaveLength(1);
    expect(notifications).toHaveLength(4);
    expect(notifications.map(({ recipient_role, channel }) => `${recipient_role}:${channel}`)).toEqual([
      'CRO:EMAIL', 'CRO:WHATSAPP', 'PARENT:EMAIL', 'PARENT:WHATSAPP',
    ]);
    expect(notifications.filter(({ recipient_role }) => recipient_role === 'PARENT').every(({ body }) =>
      /https?:\/\/[^\s]+\/parent\/[A-Za-z0-9_-]{43}/.test(body))).toBe(true);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ job_type: 'PARENT_FORM_REMINDER', sequence_no: 1 });
    expect(jobs[0]!.run_at.getTime() - jobs[0]!.original_due_at.getTime()).toBe(0);
    expect(DateTime.fromJSDate(jobs[0]!.original_due_at, { zone: 'Asia/Kolkata' }).toFormat('yyyy-MM-dd HH:mm'))
      .toBe('2026-12-14 14:00');
  });

  it('pushes the 22:00 initial sends and 02:00 reminder to 08:00 while preserving original due time', async () => {
    await setClockTo(db, DateTime.fromISO('2026-12-14T22:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const response = await payment();
    expect(response.statusCode).toBe(201);
    const studentId = response.json<{ studentId: string }>().studentId;
    const notifications = await db<{ next_attempt_at: Date }[]>`
      SELECT next_attempt_at FROM notifications WHERE student_id = ${studentId}
    `;
    expect(notifications).toHaveLength(4);
    expect(notifications.every(({ next_attempt_at }) =>
      DateTime.fromJSDate(next_attempt_at, { zone: 'Asia/Kolkata' }).toFormat('yyyy-MM-dd HH:mm') === '2026-12-15 08:00')).toBe(true);
    const [job] = await db<{ original_due_at: Date; run_at: Date }[]>`
      SELECT original_due_at, run_at FROM scheduled_jobs WHERE student_id = ${studentId}
    `;
    expect(DateTime.fromJSDate(job!.original_due_at, { zone: 'Asia/Kolkata' }).toFormat('yyyy-MM-dd HH:mm')).toBe('2026-12-15 02:00');
    expect(DateTime.fromJSDate(job!.run_at, { zone: 'Asia/Kolkata' }).toFormat('yyyy-MM-dd HH:mm')).toBe('2026-12-15 08:00');
  });

  it('keeps every onboarding record unchanged on duplicate webhook delivery', async () => {
    expect((await payment('evt_duplicate_stage2', 'pay_duplicate_stage2')).statusCode).toBe(201);
    const before = await counts();
    expect((await payment('evt_duplicate_stage2', 'pay_duplicate_stage2')).statusCode).toBe(200);
    expect(await counts()).toEqual(before);
  });

  it('rolls back payment, student, token, notification, and job rows after an in-transaction failure', async () => {
    await expect(withTx(async (tx) => {
      await tx`INSERT INTO payment_events (provider, event_id, payload, signature_ok)
               VALUES ('razorpay', 'evt_rollback_stage2', ${tx.json({})}, TRUE)`;
      const config = await loadConfig(tx);
      await startOnboardingTx(tx, {
        trigger: { type: 'PAYMENT', key: 'payment:razorpay:pay_rollback_stage2' },
        contacts: contactsSchema.parse(notes), actor: 'test',
      });
      expect(config.tokenTtlHours).toBeGreaterThan(0);
      throw new Error('force rollback');
    })).rejects.toThrow('force rollback');
    expect(await counts()).toEqual({ students: 0, paymentEvents: 0, tokens: 0, notifications: 0, jobs: 0 });
  });

  it('resends distinct links, revokes prior tokens, records events, and overrides paused automation', async () => {
    const studentId = await createTrial('Resend Student');
    await setClockTo(db, DateTime.fromISO('2026-12-14T22:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const [student] = await db<{ automation_paused: boolean }[]>`SELECT automation_paused FROM students WHERE id = ${studentId}`;
    const [initial] = await db<{ body: string }[]>`
      SELECT body FROM notifications WHERE student_id = ${studentId} AND recipient_role = 'PARENT' AND channel = 'WHATSAPP'
    `;
    const oldLink = initial!.body.match(/https?:\/\/[^\s]+\/parent\/[A-Za-z0-9_-]{43}/)![0];
    const oldToken = oldLink.split('/').at(-1)!;
    await db`UPDATE students SET automation_paused = TRUE WHERE id = ${studentId}`;
    const first = await withTx((tx) => resendParentLink(tx, studentId, 'admin:test'));
    const second = await withTx((tx) => resendParentLink(tx, studentId, 'admin:test'));
    expect(first.sequence).toBe('resend-0');
    expect(second.sequence).toBe('resend-1');
    expect(first.link).not.toBe(oldLink);
    expect(second.link).not.toBe(first.link);
    const oldPage = await app.inject({ method: 'GET', url: oldLink.replace(getEnv().APP_BASE_URL, '') });
    expect(oldPage.statusCode).toBe(404);
    expect(oldPage.body).toContain('no longer active');
    const rows = await db<{ seq: string; body: string; next_attempt_at: Date }[]>`
      SELECT split_part(dedupe_key, ':', 3) AS seq, body, next_attempt_at FROM notifications
       WHERE student_id = ${studentId} AND template_key = 'PARENT_FORM_LINK'
       ORDER BY created_at, id
    `;
    expect(rows.map(({ seq }) => seq).sort()).toEqual(['0', '0', 'resend-0', 'resend-0', 'resend-1', 'resend-1'].sort());
    expect(rows.filter(({ seq }) => seq.startsWith('resend-')).map(({ body }) => body.includes('/parent/'))).toEqual([true, true, true, true]);
    expect(rows.filter(({ seq }) => seq.startsWith('resend-')).every(({ next_attempt_at }) =>
      DateTime.fromJSDate(next_attempt_at, { zone: 'Asia/Kolkata' }).toFormat('yyyy-MM-dd HH:mm') === '2026-12-15 08:00')).toBe(true);
    const eventRows = await db<{ event_type: string; metadata: { sequence: string } }[]>`
      SELECT event_type, metadata FROM onboarding_events WHERE student_id = ${studentId} AND event_type = 'MANUAL_RESEND'
      ORDER BY id
    `;
    expect(eventRows.map(({ metadata }) => metadata.sequence)).toEqual(['resend-0', 'resend-1']);
    const [after] = await db<{ automation_paused: boolean; status: string }[]>`
      SELECT automation_paused, status FROM students WHERE id = ${studentId}
    `;
    expect(student?.automation_paused).toBe(false);
    expect(after).toEqual({ automation_paused: true, status: 'PARENT_FORM_PENDING' });
    expect(oldToken).toBeTruthy();
  });

  it('schedules immediate escalation instead of a parent reminder when maxReminders is zero', async () => {
    await saveConfigKey(db, 'max_reminders', 0);
    const response = await payment('evt_no_reminders', 'pay_no_reminders');
    expect(response.statusCode).toBe(201);
    const studentId = response.json<{ studentId: string }>().studentId;
    const rows = await db<{ job_type: string; sequence_no: number; payload: { stages: string[] } }[]>`
      SELECT job_type, sequence_no, payload FROM scheduled_jobs WHERE student_id = ${studentId}
    `;
    expect(rows).toEqual([{ job_type: 'CRO_ESCALATION', sequence_no: 1, payload: { stages: ['PARENT_FORM_PENDING'] } }]);
  });
});

afterAll(async () => {
  await app.close();
});
