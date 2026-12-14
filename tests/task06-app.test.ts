import { afterAll, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { DateTime } from 'luxon';
import { buildApp } from '../src/server.js';
import { getDb } from '../src/db/client.js';
import { getEnv } from '../src/config/env.js';
import { saveConfigKey } from '../src/domain/config.js';
import { claimJobs, processJob } from '../src/domain/jobs/engine.js';
import { runTick } from '../src/worker/tick.js';
import { advanceClock, setClockTo } from '../src/lib/clock.js';

const app = buildApp();
const db = getDb();
const contacts = {
  student_name: 'App Student', student_phone: '9876500011', parent_name: 'App Parent',
  parent_phone: '9876500012', parent_email: 'app-parent@example.test',
};
const form = {
  parent_name: 'Confirmed Parent', parent_phone: '9876500012', parent_email: 'confirmed@example.test',
  data: { school: 'North School' },
};
let id = 0;

async function pay(): Promise<string> {
  id += 1;
  const body = JSON.stringify({
    event: 'payment.captured', payload: { payment: { entity: { id: `pay_app_${id}`, notes: contacts } } },
  });
  const signature = createHmac('sha256', getEnv().PAYMENT_WEBHOOK_SECRET).update(body).digest('hex');
  const response = await app.inject({
    method: 'POST', url: '/api/webhooks/payment', payload: body,
    headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature, 'x-razorpay-event-id': `evt_app_${id}` },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ studentId: string }>().studentId;
}

async function moveToAppPending(): Promise<string> {
  const studentId = await pay();
  const [link] = await db<{ body: string }[]>`
    SELECT body FROM notifications WHERE student_id = ${studentId} AND template_key = 'PARENT_FORM_LINK'
      AND recipient_role = 'PARENT' AND channel = 'WHATSAPP'
  `;
  const token = link?.body.match(/\/parent\/([A-Za-z0-9_-]{43})/)?.[1];
  if (!token) throw new Error('Missing parent token');
  const response = await app.inject({ method: 'POST', url: `/api/parent/${token}/submit`, payload: form });
  expect(response.statusCode).toBe(201);
  return studentId;
}

async function appEvent(path: string, studentId: string, key = getEnv().APP_API_KEY) {
  return app.inject({
    method: 'POST', url: path, payload: { student_id: studentId },
    headers: { 'x-app-key': key },
  });
}

async function at(hour: number, minute = 0): Promise<void> {
  await setClockTo(db, DateTime.fromObject({ year: 2026, month: 12, day: 14, hour, minute }, { zone: 'Asia/Kolkata' }).toJSDate());
}

describe('Task 06 app install and first login', () => {
  it('authenticates app events, handles unknown students, and records ping once', async () => {
    await at(10);
    const studentId = await moveToAppPending();
    expect((await appEvent('/api/app/ping', studentId, 'wrong')).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/app/ping', payload: { student_id: studentId } })).statusCode).toBe(401);
    expect((await appEvent('/api/app/ping', '00000000-0000-0000-0000-000000000000')).statusCode).toBe(404);

    const ping = await appEvent('/api/app/ping', studentId);
    expect(ping.statusCode).toBe(200);
    expect(ping.json()).toEqual({ applied: true });
    expect((await appEvent('/api/app/ping', studentId)).json()).toEqual({ applied: false });
    const [student] = await db<{ status: string; first_launch_at: Date; first_login_at: Date | null }[]>`
      SELECT status, first_launch_at, first_login_at FROM students WHERE id = ${studentId}
    `;
    expect(student?.status).toBe('APP_INSTALLED');
    expect(student?.first_launch_at).toBeInstanceOf(Date);
    expect(student?.first_login_at).toBeNull();
    expect((await db<{ count: number }[]>`SELECT count(*)::int AS count FROM onboarding_events WHERE student_id = ${studentId} AND event_type='APP_LAUNCHED'`)[0]?.count).toBe(1);
  });

  it('records first login after ping and directly with a synthetic launch event, once', async () => {
    await at(10);
    const launchedId = await moveToAppPending();
    await appEvent('/api/app/ping', launchedId);
    const login = await appEvent('/api/app/first-login', launchedId);
    expect(login.statusCode).toBe(200);
    expect(login.json()).toEqual({ applied: true });
    expect((await appEvent('/api/app/first-login', launchedId)).json()).toEqual({ applied: false });
    const [launched] = await db<{ status: string; first_login_at: Date; status_changed_at: Date }[]>`
      SELECT status, first_login_at, status_changed_at FROM students WHERE id = ${launchedId}
    `;
    expect(launched?.status).toBe('QUESTIONS_IN_PROGRESS');
    expect(launched?.first_login_at).toBeInstanceOf(Date);
    expect(launched?.status_changed_at).toEqual(launched?.first_login_at);

    const directId = await moveToAppPending();
    const direct = await appEvent('/api/app/first-login', directId);
    expect(direct.json()).toEqual({ applied: true });
    const events = await db<{ event_type: string; metadata: Record<string, unknown> }[]>`
      SELECT event_type, metadata FROM onboarding_events WHERE student_id = ${directId} ORDER BY id
    `;
    expect(events.slice(-2)).toEqual([
      { event_type: 'APP_LAUNCHED', metadata: { synthetic: true, reason: 'lost_launch_ping' } },
      { event_type: 'FIRST_LOGIN', metadata: '{}' },
    ]);
    const [directStudent] = await db<{ status: string; first_launch_at: Date; first_login_at: Date; status_changed_at: Date }[]>`
      SELECT status, first_launch_at, first_login_at, status_changed_at FROM students WHERE id = ${directId}
    `;
    expect(directStudent?.status).toBe('QUESTIONS_IN_PROGRESS');
    expect(directStudent?.first_launch_at).toEqual(directStudent?.first_login_at);
    expect(directStudent?.status_changed_at).toEqual(directStudent?.first_login_at);
  });

  it('cancels pending app reminders on login and stage-guards queued reminder messages', async () => {
    await at(10);
    const studentId = await moveToAppPending();
    await advanceClock(db, 241);
    await runTick(db, { workerId: 'task06-reminder' });
    const queued = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notifications WHERE student_id = ${studentId}
       AND template_key IN ('APP_REMINDER', 'CRO_APP_REMINDER') AND status = 'DELIVERED'
    `;
    expect(queued[0]?.count).toBeGreaterThan(0);
    // Queue another round without delivering it, then login: delivery must cancel its stale stage-bound messages.
    const [job] = await db<{ id: string }[]>`
      SELECT id FROM scheduled_jobs WHERE student_id = ${studentId} AND job_type='APP_INSTALL_REMINDER' AND status='PENDING'
    `;
    expect(job).toBeTruthy();
    await advanceClock(db, 241);
    const claimed = await claimJobs(db, 'task06-queue');
    expect(claimed.map(({ id }) => id)).toContain(job!.id);
    await processJob(db, claimed.find(({ id }) => id === job!.id)!, 'task06-queue');
    const [pending] = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notifications WHERE student_id = ${studentId}
       AND template_key IN ('APP_REMINDER', 'CRO_APP_REMINDER') AND status='PENDING'
    `;
    expect(pending?.count).toBeGreaterThan(0);
    expect((await appEvent('/api/app/first-login', studentId)).json()).toEqual({ applied: true });
    const [cancelledJob] = await db<{ status: string }[]>`
      SELECT status FROM scheduled_jobs WHERE student_id = ${studentId} AND job_type='APP_INSTALL_REMINDER' AND status='CANCELLED'
    `;
    expect(cancelledJob?.status).toBe('CANCELLED');
    await runTick(db, { workerId: 'task06-stage-guard' });
    const cancelledMessages = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notifications WHERE student_id = ${studentId}
       AND template_key IN ('APP_REMINDER', 'CRO_APP_REMINDER') AND status='CANCELLED'
    `;
    expect(cancelledMessages[0]?.count).toBeGreaterThan(0);
  });

  it('schedules app reminders from actual processing time and pushes quiet-hour due work to 08:00', async () => {
    await at(10);
    const studentId = await moveToAppPending();
    await advanceClock(db, 241);
    await runTick(db, { workerId: 'task06-schedule' });
    const [firstRound] = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notifications WHERE student_id = ${studentId} AND template_key='APP_REMINDER'
    `;
    expect(firstRound?.count).toBe(3);

    await at(18, 1);
    await advanceClock(db, 241);
    await runTick(db, { workerId: 'task06-quiet' });
    const [nextJob] = await db<{ sequence_no: number; run_at: Date; original_due_at: Date }[]>`
      SELECT sequence_no, run_at, original_due_at FROM scheduled_jobs
       WHERE student_id = ${studentId} AND job_type='APP_INSTALL_REMINDER' AND status='PENDING'
    `;
    expect(nextJob?.sequence_no).toBe(3);
    expect(DateTime.fromJSDate(nextJob!.run_at, { zone: 'utc' }).setZone('Asia/Kolkata').toFormat('HH:mm')).toBe('08:00');
    expect(DateTime.fromJSDate(nextJob!.original_due_at, { zone: 'utc' }).setZone('Asia/Kolkata').toFormat('HH:mm')).toBe('02:02');
  });

  it('escalates after the configured max app reminders and keeps the app stage', async () => {
    await at(10);
    await saveConfigKey(db, 'max_reminders', 1);
    const studentId = await moveToAppPending();
    await advanceClock(db, 241);
    await runTick(db, { workerId: 'task06-max-1' });
    await advanceClock(db, 241);
    await runTick(db, { workerId: 'task06-max-escalate' });
    const [student] = await db<{ status: string; needs_attention: boolean; attention_reason: string }[]>`
      SELECT status, needs_attention, attention_reason FROM students WHERE id = ${studentId}
    `;
    expect(student).toEqual({ status: 'APP_INSTALL_PENDING', needs_attention: true, attention_reason: 'REMINDERS_EXHAUSTED' });
    const [croNotice] = await db<{ status: string }[]>`
      SELECT status FROM notifications WHERE student_id = ${studentId} AND template_key='CRO_ESCALATION' AND recipient_role='CRO'
    `;
    expect(croNotice?.status).toBe('DELIVERED');
    expect((await db<{ count: number }[]>`SELECT count(*)::int AS count FROM notifications WHERE student_id=${studentId} AND template_key='APP_REMINDER'`)[0]?.count).toBe(3);
  });

  it('completes the payment-to-first-login chain and records the authoritative stage timestamp', async () => {
    await at(10);
    const studentId = await pay();
    await advanceClock(db, 241);
    await runTick(db, { workerId: 'task06-full-parent-reminder' });
    const [link] = await db<{ body: string }[]>`
      SELECT body FROM notifications WHERE student_id=${studentId} AND template_key='PARENT_FORM_LINK' AND channel='WHATSAPP'
    `;
    const token = link?.body.match(/\/parent\/([A-Za-z0-9_-]{43})/)?.[1];
    if (!token) throw new Error('Missing parent token');
    const submitted = await app.inject({ method: 'POST', url: `/api/parent/${token}/submit`, payload: form });
    expect(submitted.statusCode).toBe(201);
    await advanceClock(db, 241);
    await runTick(db, { workerId: 'task06-full-app-reminder' });
    expect((await appEvent('/api/app/ping', studentId)).json()).toEqual({ applied: true });
    const [installed] = await db<{ status: string; first_launch_at: Date; status_changed_at: Date }[]>`
      SELECT status, first_launch_at, status_changed_at FROM students WHERE id=${studentId}
    `;
    expect(installed?.status).toBe('APP_INSTALLED');
    expect(installed?.status_changed_at).toEqual(installed?.first_launch_at);
    await advanceClock(db, 2);
    expect((await appEvent('/api/app/first-login', studentId)).json()).toEqual({ applied: true });
    const [active] = await db<{ status: string; first_login_at: Date; status_changed_at: Date }[]>`
      SELECT status, first_login_at, status_changed_at FROM students WHERE id=${studentId}
    `;
    expect(active?.status).toBe('QUESTIONS_IN_PROGRESS');
    expect(active?.status_changed_at).toEqual(active?.first_login_at);
    const [counts] = await db<{ launches: number; logins: number; appMessages: number }[]>`
      SELECT count(*) FILTER (WHERE event_type='APP_LAUNCHED')::int AS launches,
             count(*) FILTER (WHERE event_type='FIRST_LOGIN')::int AS logins,
             (SELECT count(*)::int FROM notifications WHERE student_id=${studentId} AND template_key IN ('APP_LINK','APP_REMINDER')) AS "appMessages"
        FROM onboarding_events WHERE student_id=${studentId}
    `;
    expect(counts).toEqual({ launches: 1, logins: 1, appMessages: 6 });
  });
});

afterAll(async () => {
  await app.close();
});
