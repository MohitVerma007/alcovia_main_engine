import { afterAll, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { DateTime } from 'luxon';
import { buildApp } from '../src/server.js';
import { getDb, withTx } from '../src/db/client.js';
import { getEnv } from '../src/config/env.js';
import { saveConfigKey } from '../src/domain/config.js';
import { applyTransition } from '../src/domain/state.js';
import { claimJobs, processJob } from '../src/domain/jobs/engine.js';
import { deliverDue } from '../src/domain/notifications/deliver.js';
import { advanceClock, setClockTo } from '../src/lib/clock.js';
import { runTick } from '../src/worker/tick.js';

const app = buildApp();
const db = getDb();
const paymentNotes = {
  student_name: 'Stage Three Student',
  student_phone: '9876500001',
  parent_name: 'Stage Three Parent',
  parent_phone: '9876500002',
  parent_email: 'stage3-parent@example.test',
};

async function payment(eventId = 'evt_stage3', paymentId = 'pay_stage3'): Promise<string> {
  const body = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: { id: paymentId, notes: paymentNotes } } },
  });
  const signature = createHmac('sha256', getEnv().PAYMENT_WEBHOOK_SECRET).update(body).digest('hex');
  const response = await app.inject({
    method: 'POST', url: '/api/webhooks/payment', payload: body,
    headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature, 'x-razorpay-event-id': eventId },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ studentId: string }>().studentId;
}

async function setTime(iso: string): Promise<void> {
  await setClockTo(db, DateTime.fromISO(iso, { zone: 'Asia/Kolkata' }).toJSDate());
}

async function notificationRows(studentId: string, templateKey?: string): Promise<{
  template_key: string; recipient_role: string; status: string; dedupe_key: string; next_attempt_at: Date | null;
}[]> {
  return db`
    SELECT template_key, recipient_role, status, dedupe_key, next_attempt_at FROM notifications
     WHERE student_id = ${studentId} ${templateKey ? db`AND template_key = ${templateKey}` : db``}
     ORDER BY dedupe_key
  `;
}

async function tick(workerId = 'stage3-test'): Promise<void> {
  await runTick(db, { workerId });
}

describe('Stage 3 parent reminders and escalation', () => {
  it('runs the demo reminder timeline from actual processing time through quiet hours', async () => {
    await setTime('2026-12-14T10:00:00');
    const studentId = await payment();
    await tick('demo-worker');
    let initial = await notificationRows(studentId);
    expect(initial).toHaveLength(4);
    expect(initial.every(({ status }) => status === 'DELIVERED')).toBe(true);

    await advanceClock(db, 241);
    await tick('demo-worker');
    expect(await notificationRows(studentId, 'PARENT_FORM_REMINDER')).toHaveLength(2);

    await advanceClock(db, 241);
    await tick('demo-worker');
    expect(await notificationRows(studentId, 'PARENT_FORM_REMINDER')).toHaveLength(4);
    let [thirdJob] = await db<{ original_due_at: Date; run_at: Date }[]>`
      SELECT original_due_at, run_at FROM scheduled_jobs
       WHERE student_id = ${studentId} AND job_type = 'PARENT_FORM_REMINDER' AND sequence_no = 3
    `;
    expect(DateTime.fromJSDate(thirdJob!.original_due_at, { zone: 'Asia/Kolkata' }).toFormat('yyyy-MM-dd HH:mm'))
      .toBe('2026-12-14 22:02');
    expect(DateTime.fromJSDate(thirdJob!.run_at, { zone: 'Asia/Kolkata' }).toFormat('yyyy-MM-dd HH:mm'))
      .toBe('2026-12-15 08:00');

    await setTime('2026-12-15T07:59:00');
    await tick('demo-worker');
    initial = await notificationRows(studentId);
    expect(initial.filter(({ template_key }) => template_key === 'PARENT_FORM_REMINDER')).toHaveLength(4);

    await setTime('2026-12-15T08:00:30');
    await tick('demo-worker');
    expect(await notificationRows(studentId, 'PARENT_FORM_REMINDER')).toHaveLength(6);
    const [fourthJob] = await db<{ original_due_at: Date; run_at: Date }[]>`
      SELECT original_due_at, run_at FROM scheduled_jobs
       WHERE student_id = ${studentId} AND job_type = 'PARENT_FORM_REMINDER' AND sequence_no = 4
    `;
    expect(DateTime.fromJSDate(fourthJob!.original_due_at, { zone: 'Asia/Kolkata' }).toFormat('yyyy-MM-dd HH:mm:ss'))
      .toBe('2026-12-15 12:00:30');
    expect(fourthJob!.run_at.getTime()).toBe(fourthJob!.original_due_at.getTime());
  });

  it('sends only one reminder after a two-day jump and schedules the next interval from now', async () => {
    await setTime('2026-12-14T10:00:00');
    const studentId = await payment('evt_jump', 'pay_jump');
    await tick('jump-worker');
    await advanceClock(db, 2 * 24 * 60);
    await tick('jump-worker');
    expect(await notificationRows(studentId, 'PARENT_FORM_REMINDER')).toHaveLength(2);
    const [next] = await db<{ run_at: Date }[]>`
      SELECT run_at FROM scheduled_jobs WHERE student_id = ${studentId} AND job_type = 'PARENT_FORM_REMINDER' AND sequence_no = 2
    `;
    const [due] = await db<{ delta_seconds: number }[]>`
      SELECT extract(epoch FROM (run_at - virtual_now()))::int AS delta_seconds
        FROM scheduled_jobs WHERE student_id = ${studentId} AND job_type = 'PARENT_FORM_REMINDER' AND sequence_no = 2
    `;
    expect(next?.run_at).toBeInstanceOf(Date);
    expect(due?.delta_seconds).toBeGreaterThan(239 * 60);
    expect(due?.delta_seconds).toBeLessThanOrEqual(240 * 60);
  });

  it('escalates after the final reminder, repeats to the configured maximum, and leaves stage unchanged', async () => {
    await saveConfigKey(db, 'max_reminders', 2);
    await setTime('2026-12-14T10:00:00');
    const studentId = await payment('evt_escalate', 'pay_escalate');
    await tick('escalation-worker');
    await advanceClock(db, 241);
    await tick('escalation-worker');
    await advanceClock(db, 241);
    await tick('escalation-worker');
    expect(await notificationRows(studentId, 'PARENT_FORM_REMINDER')).toHaveLength(4);
    await setTime('2026-12-15T08:00:00');
    await tick('escalation-worker');
    let [student] = await db<{ status: string; needs_attention: boolean; attention_reason: string }[]>`
      SELECT status, needs_attention, attention_reason FROM students WHERE id = ${studentId}
    `;
    expect(student).toEqual({ status: 'PARENT_FORM_PENDING', needs_attention: true, attention_reason: 'REMINDERS_EXHAUSTED' });
    expect(await notificationRows(studentId, 'CRO_ESCALATION')).toHaveLength(2);

    await advanceClock(db, 24 * 60);
    await tick('escalation-worker');
    await advanceClock(db, 24 * 60);
    await tick('escalation-worker');
    expect(await notificationRows(studentId, 'CRO_ESCALATION')).toHaveLength(6);
    await advanceClock(db, 24 * 60);
    await tick('escalation-worker');
    expect(await notificationRows(studentId, 'CRO_ESCALATION')).toHaveLength(6);
    const [pendingEscalations] = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM scheduled_jobs
       WHERE student_id = ${studentId} AND job_type = 'CRO_ESCALATION' AND status IN ('PENDING','PROCESSING')
    `;
    expect(pendingEscalations?.count).toBe(0);
    [student] = await db<{ status: string; needs_attention: boolean; attention_reason: string }[]>`
      SELECT status, needs_attention, attention_reason FROM students WHERE id = ${studentId}
    `;
    expect(student).toEqual({ status: 'PARENT_FORM_PENDING', needs_attention: true, attention_reason: 'REMINDERS_EXHAUSTED' });
  });

  it('uses a changed reminder interval for the next job and transition cancels work and guarded notifications', async () => {
    await setTime('2026-12-14T10:00:00');
    const studentId = await payment('evt_transition', 'pay_transition');
    await tick('transition-worker');
    await saveConfigKey(db, 'reminder_interval_minutes', 60);
    await advanceClock(db, 241);
    const [claimed] = await claimJobs(db, 'transition-worker');
    expect(claimed?.sequenceNo).toBe(1);
    expect(await processJob(db, claimed!, 'transition-worker')).toBe('done');

    const [next] = await db<{ delaySeconds: number }[]>`
      SELECT extract(epoch FROM (run_at - virtual_now()))::int AS "delaySeconds"
        FROM scheduled_jobs WHERE student_id = ${studentId} AND job_type = 'PARENT_FORM_REMINDER' AND sequence_no = 2
    `;
    expect(next?.delaySeconds).toBeGreaterThan(3590);
    expect(next?.delaySeconds).toBeLessThanOrEqual(3600);
    await db`UPDATE students SET needs_attention = TRUE, attention_reason = 'REMINDERS_EXHAUSTED', attention_since = virtual_now() WHERE id = ${studentId}`;
    const transition = await withTx((tx) => applyTransition(tx, studentId, 'FORM_SUBMITTED', 'parent'));
    expect(transition).toMatchObject({ applied: true, to: 'APP_INSTALL_PENDING' });
    await deliverDue(db);
    const reminderRows = await notificationRows(studentId, 'PARENT_FORM_REMINDER');
    expect(reminderRows.every(({ status }) => status === 'CANCELLED')).toBe(true);
    const [remaining] = await db<{ status: string; needs_attention: boolean; attention_reason: string | null }[]>`
      SELECT status, needs_attention, attention_reason FROM students WHERE id = ${studentId}
    `;
    expect(remaining).toEqual({ status: 'APP_INSTALL_PENDING', needs_attention: false, attention_reason: null });
    const [pending] = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM scheduled_jobs
       WHERE student_id = ${studentId} AND job_type IN ('PARENT_FORM_REMINDER','CRO_ESCALATION') AND status = 'PENDING'
    `;
    expect(pending?.count).toBe(0);
  });

  it('deduplicates reminder effects across concurrent worker ticks', async () => {
    await setTime('2026-12-14T10:00:00');
    const studentId = await payment('evt_concurrent', 'pay_concurrent');
    await tick('concurrent-seed');
    await advanceClock(db, 241);
    await Promise.all([
      runTick(db, { workerId: 'parallel-a' }),
      runTick(db, { workerId: 'parallel-b' }),
      runTick(db, { workerId: 'parallel-c' }),
    ]);
    const rows = await notificationRows(studentId, 'PARENT_FORM_REMINDER');
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(({ dedupe_key }) => dedupe_key)).size).toBe(2);
    const croRows = await notificationRows(studentId, 'CRO_FORM_REMINDER');
    expect(croRows).toHaveLength(2);
    expect(new Set(croRows.map(({ dedupe_key }) => dedupe_key)).size).toBe(2);
  });

  it('recovers a claimed reminder after worker restart and produces one effect set', async () => {
    await setTime('2026-12-14T10:00:00');
    const studentId = await payment('evt_restart', 'pay_restart');
    await tick('restart-seed');
    await advanceClock(db, 241);
    const [claimed] = await claimJobs(db, 'crashed-worker');
    expect(claimed?.sequenceNo).toBe(1);
    await db`UPDATE scheduled_jobs SET locked_until = now() - interval '1 second' WHERE id = ${claimed!.id}`;
    await tick('recovery-worker');
    expect(await notificationRows(studentId, 'PARENT_FORM_REMINDER')).toHaveLength(2);
    expect(await notificationRows(studentId, 'CRO_FORM_REMINDER')).toHaveLength(2);
    const [job] = await db<{ attempts: number; status: string }[]>`
      SELECT attempts, status FROM scheduled_jobs WHERE id = ${claimed!.id}
    `;
    expect(job).toEqual({ attempts: 2, status: 'DONE' });
  });
});

afterAll(async () => {
  await app.close();
});
