import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { buildApp } from '../src/server.js';
import { getDb, withTx } from '../src/db/client.js';
import { hashPassword } from '../src/admin/auth.js';
import { startOnboardingTx } from '../src/domain/onboarding.js';
import { applyTransition } from '../src/domain/state.js';
import { advanceClock, setClockTo } from '../src/lib/clock.js';
import { loadConfig } from '../src/domain/config.js';

const app = buildApp();
const db = getDb();
const email = 'task09-controls@example.test';
const password = 'Task-09-Control-Password-25';

async function login(): Promise<{ cookie: string; csrf: string }> {
  const response = await app.inject({ method: 'POST', url: '/admin/login', payload: { email, password } });
  expect(response.statusCode).toBe(303);
  const setCookie = response.headers['set-cookie'];
  const values = (Array.isArray(setCookie) ? setCookie : [setCookie]).filter((value): value is string => typeof value === 'string');
  const session = values.find((value) => value.startsWith('alcovia_admin_session='))?.split(';')[0];
  const csrfCookie = values.find((value) => value.startsWith('alcovia_admin_csrf='))?.split(';')[0];
  const csrf = csrfCookie?.slice('alcovia_admin_csrf='.length);
  if (!session || !csrfCookie || !csrf) throw new Error('Admin cookies were not set');
  return { cookie: `${session}; ${csrfCookie}`, csrf };
}

async function postForm(url: string, cookie: string, csrf: string | null, fields: Record<string, string> = {}) {
  const payload = new URLSearchParams({ ...fields, ...(csrf ? { _csrf: csrf } : {}) }).toString();
  return app.inject({ method: 'POST', url, headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, payload });
}

async function createStudent(name = 'Controls student'): Promise<string> {
  const result = await withTx((tx) => startOnboardingTx(tx, {
    trigger: { type: 'TRIAL', key: `trial:task09-${crypto.randomUUID()}` },
    contacts: { student_name: name, student_phone: '+919788800001', parent_name: `${name} Parent`, parent_phone: '+919788800002', parent_email: `${crypto.randomUUID()}@example.test` },
    actor: 'test:task09',
  }));
  return result.studentId;
}

async function setTestClock(): Promise<void> {
  await setClockTo(db, DateTime.fromISO('2026-12-15T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
}

beforeEach(async () => {
  await db`INSERT INTO admin_users (email, password_hash) VALUES (${email}, ${await hashPassword(password)})`;
  await setTestClock();
});

describe('Task 09 admin Phase A controls', () => {
  it('grants a trial idempotently using the one-time form key and records the admin actor', async () => {
    const auth = await login();
    const form = await app.inject({ method: 'GET', url: '/admin/trials', headers: { cookie: auth.cookie } });
    expect(form.statusCode).toBe(200);
    const key = form.body.match(/name="idempotency_key" value="([^"]+)"/)?.[1];
    expect(key).toMatch(/^[0-9a-f-]{36}$/i);
    const payload = { student_name: 'Trial UI Student', student_phone: '', parent_name: 'Trial UI Parent', parent_phone: '+919788800012', parent_email: 'trial-ui@example.test', cro_id: '' };
    const first = await postForm('/admin/trials', auth.cookie, auth.csrf, { ...payload, idempotency_key: key! });
    const second = await postForm('/admin/trials', auth.cookie, auth.csrf, { ...payload, idempotency_key: key! });
    expect(first.statusCode).toBe(200);
    expect(first.body).toContain('Trial created');
    expect(second.body).toContain('Trial already exists');
    const [row] = await db<{ id: string; actor: string; event_type: string }[]>`
      SELECT s.id, e.actor, e.event_type FROM students s JOIN onboarding_events e ON e.student_id=s.id WHERE s.trigger_key=${`trial:${key}`}
    `;
    expect(row?.event_type).toBe('TRIAL_GRANTED');
    expect(row?.actor).toBe(`admin:${(await db<{ id: string }[]>`SELECT id FROM admin_users WHERE email=${email}`)[0]?.id}`);
    expect((await db<{ count: number }[]>`SELECT count(*)::int AS count FROM students WHERE trigger_key=${`trial:${key}`}`)[0]?.count).toBe(1);
  });

  it('pauses jobs and delivery, resumes them, and logs both mutations as the admin', async () => {
    const studentId = await createStudent('Pause student');
    const auth = await login();
    expect((await postForm(`/admin/students/${studentId}/automation`, auth.cookie, auth.csrf, { action: 'pause' })).statusCode).toBe(303);
    await advanceClock(db, 4 * 60);
    const pausedPage = await app.inject({ method: 'GET', url: `/admin/students/${studentId}`, headers: { cookie: auth.cookie } });
    expect(pausedPage.body).toContain('Paused since');
    const before = await db<{ pendingJobs: number; pendingNotifications: number }[]>`
      SELECT (SELECT count(*)::int FROM scheduled_jobs WHERE student_id=${studentId} AND status='PENDING') AS "pendingJobs",
             (SELECT count(*)::int FROM notifications WHERE student_id=${studentId} AND status='PENDING') AS "pendingNotifications"
    `;
    const idleTick = await postForm('/admin/controls/worker', auth.cookie, auth.csrf, { action: 'run' });
    expect(idleTick.statusCode).toBe(200);
    const stillPending = await db<{ pendingJobs: number; pendingNotifications: number }[]>`
      SELECT (SELECT count(*)::int FROM scheduled_jobs WHERE student_id=${studentId} AND status='PENDING') AS "pendingJobs",
             (SELECT count(*)::int FROM notifications WHERE student_id=${studentId} AND status='PENDING') AS "pendingNotifications"
    `;
    expect(stillPending[0]).toEqual(before[0]);
    expect((await postForm(`/admin/students/${studentId}/automation`, auth.cookie, auth.csrf, { action: 'resume' })).statusCode).toBe(303);
    const result = await postForm('/admin/controls/worker', auth.cookie, auth.csrf, { action: 'run' });
    expect(result.statusCode).toBe(200);
    const [counts] = await db<{ doneJobs: number; pending: number; delivered: number }[]>`
      SELECT (SELECT count(*)::int FROM scheduled_jobs WHERE student_id=${studentId} AND job_type='PARENT_FORM_REMINDER' AND status='DONE') AS "doneJobs",
             (SELECT count(*)::int FROM notifications WHERE student_id=${studentId} AND status='PENDING') AS pending,
             (SELECT count(*)::int FROM notifications WHERE student_id=${studentId} AND status='DELIVERED') AS delivered
    `;
    expect(counts?.doneJobs).toBeGreaterThan(0);
    expect(counts?.pending).toBe(0);
    expect(counts?.delivered).toBeGreaterThan(0);
    const events = await db<{ event_type: string; actor: string }[]>`SELECT event_type, actor FROM onboarding_events WHERE student_id=${studentId} AND event_type IN ('PAUSED','RESUMED') ORDER BY id`;
    const adminId = (await db<{ id: string }[]>`SELECT id FROM admin_users WHERE email=${email}`)[0]?.id;
    expect(events).toEqual([{ event_type: 'PAUSED', actor: `admin:${adminId}` }, { event_type: 'RESUMED', actor: `admin:${adminId}` }]);
  });

  it('resends parent links as an override while paused but preserves quiet hours and revokes the old link', async () => {
    const studentId = await createStudent('Resend parent');
    await db`UPDATE students SET automation_paused=TRUE WHERE id=${studentId}`;
    const [old] = await db<{ body: string }[]>`SELECT body FROM notifications WHERE student_id=${studentId} AND template_key='PARENT_FORM_LINK' AND channel='WHATSAPP'`;
    const oldToken = old?.body.match(/\/parent\/([A-Za-z0-9_-]{43})/)?.[1];
    expect(oldToken).toBeTruthy();
    await setClockTo(db, DateTime.fromISO('2026-12-15T22:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const auth = await login();
    const response = await postForm(`/admin/students/${studentId}/resend-parent`, auth.cookie, auth.csrf);
    expect(response.statusCode).toBe(303);
    const [newMessage] = await db<{ body: string; next_attempt_at: Date; dedupe_key: string }[]>`
      SELECT body, next_attempt_at, dedupe_key FROM notifications WHERE student_id=${studentId} AND template_key='PARENT_FORM_LINK' AND dedupe_key LIKE '%resend-0%'
    `;
    const newToken = newMessage?.body.match(/\/parent\/([A-Za-z0-9_-]{43})/)?.[1];
    expect(newToken).toBeTruthy();
    expect(newToken).not.toBe(oldToken);
    expect(newMessage?.dedupe_key).toContain('resend-0');
    expect(DateTime.fromJSDate(newMessage!.next_attempt_at, { zone: 'Asia/Kolkata' }).toFormat('yyyy-LL-dd HH:mm')).toBe('2026-12-16 08:00');
    expect((await db<{ automation_paused: boolean }[]>`SELECT automation_paused FROM students WHERE id=${studentId}`)[0]?.automation_paused).toBe(true);
    expect((await app.inject({ method: 'GET', url: `/api/parent/${oldToken}` })).json()).toMatchObject({ state: 'revoked' });
    const events = await db<{ actor: string; event_type: string }[]>`SELECT actor, event_type FROM onboarding_events WHERE student_id=${studentId} AND event_type='MANUAL_RESEND'`;
    expect(events[0]).toEqual({ actor: `admin:${(await db<{ id: string }[]>`SELECT id FROM admin_users WHERE email=${email}`)[0]?.id}`, event_type: 'MANUAL_RESEND' });
  });

  it('resends APK links only during app-install stages and re-enqueues a FAILED row without fallback linkage', async () => {
    const studentId = await createStudent('APK resend');
    await withTx((tx) => applyTransition(tx, studentId, 'FORM_SUBMITTED', 'parent'));
    const auth = await login();
    expect((await postForm(`/admin/students/${studentId}/resend-apk`, auth.cookie, auth.csrf)).statusCode).toBe(303);
    const apkRows = await db<{ count: number; actor: string }[]>`
      SELECT count(*)::int AS count, min(e.actor) AS actor FROM notifications n JOIN onboarding_events e ON e.student_id=n.student_id
       WHERE n.student_id=${studentId} AND n.template_key='APP_LINK' AND n.dedupe_key LIKE '%resend-0%' AND e.event_type='MANUAL_RESEND'
    `;
    expect(apkRows[0]?.count).toBeGreaterThan(0);
    const [failed] = await db<{ id: string }[]>`SELECT id FROM notifications WHERE student_id=${studentId} AND template_key='APP_LINK' AND channel='EMAIL' LIMIT 1`;
    if (!failed) throw new Error('Expected APP_LINK email row');
    await db`UPDATE notifications SET status='FAILED', attempts=2, error_code='TEST_FAILED', failed_at=virtual_now() WHERE id=${failed.id}`;
    const resent = await postForm(`/admin/notifications/${failed.id}/resend`, auth.cookie, auth.csrf);
    expect(resent.statusCode).toBe(303);
    const [fresh] = await db<{ status: string; fallback_of: string | null; attempts: number; dedupe_key: string }[]>`
      SELECT status, fallback_of, attempts, dedupe_key FROM notifications WHERE student_id=${studentId} AND template_key='APP_LINK' AND channel='EMAIL' AND dedupe_key LIKE '%resend-1%'
    `;
    expect(fresh).toEqual({ status: 'PENDING', fallback_of: null, attempts: 0, dedupe_key: `${studentId}:APP_LINK:resend-1:PARENT:EMAIL` });
    const audit = await db<{ actor: string; event_type: string; metadata: unknown }[]>`SELECT actor, event_type, metadata FROM onboarding_events WHERE student_id=${studentId} AND event_type='MANUAL_RESEND' ORDER BY id`;
    expect(audit).toHaveLength(2);
    const adminId = (await db<{ id: string }[]>`SELECT id FROM admin_users WHERE email=${email}`)[0]?.id;
    expect(audit.every((entry) => entry.actor === `admin:${adminId}`)).toBe(true);
  });

  it('protects all admin mutations with CSRF and hides simulator routes in production', async () => {
    const studentId = await createStudent();
    const auth = await login();
    const mutations: Array<[string, Record<string, string>]> = [
      ['/admin/trials', { student_name: 'No csrf', parent_name: 'Parent', parent_phone: '+919788800012', parent_email: 'no-csrf@example.test', idempotency_key: crypto.randomUUID() }],
      [`/admin/students/${studentId}/automation`, { action: 'pause' }],
      ['/admin/students/bulk-automation', { action: 'pause', student_ids: studentId }],
      [`/admin/students/${studentId}/resend-parent`, {}],
      [`/admin/students/${studentId}/resend-apk`, {}],
      ['/admin/controls/clock', { action: 'advance', minutes: '60' }],
      ['/admin/controls/worker', { action: 'run' }],
      ['/admin/controls/mock', { channel: 'SMS', mode: 'ok' }],
      ['/admin/simulators/payment', { student_name: 'No csrf', parent_name: 'Parent', parent_phone: '+919788800012', parent_email: 'sim@example.test', event_id: 'evt-no-csrf', payment_id: 'pay-no-csrf' }],
      ['/admin/simulators/parent-link', { student_id: studentId }],
      ['/admin/simulators/app-launch', { student_id: studentId }],
      ['/admin/simulators/first-login', { student_id: studentId }],
      ['/admin/simulators/answer', { student_id: studentId, answer: '"yes"' }],
    ];
    for (const [url, fields] of mutations) expect((await postForm(url, auth.cookie, null, fields)).statusCode, url).toBe(403);
    const oldNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect((await app.inject({ method: 'GET', url: '/admin/simulators', headers: { cookie: auth.cookie } })).statusCode).toBe(404);
      const page = await app.inject({ method: 'GET', url: '/admin', headers: { cookie: auth.cookie } });
      expect(page.body).not.toContain('href="/admin/simulators"');
    } finally {
      if (oldNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = oldNodeEnv;
    }
  });

  it('moves the virtual clock, drains due reminders, updates mock modes, and runs simulator events as the admin', async () => {
    const studentId = await createStudent('Clock control');
    const auth = await login();
    expect((await postForm('/admin/controls/clock', auth.cookie, auth.csrf, { action: 'advance', minutes: '240' })).statusCode).toBe(303);
    const [due] = await db<{ due: boolean }[]>`SELECT run_at <= virtual_now() AS due FROM scheduled_jobs WHERE student_id=${studentId} AND job_type='PARENT_FORM_REMINDER'`;
    expect(due?.due).toBe(true);
    const tick = await postForm('/admin/controls/worker', auth.cookie, auth.csrf, { action: 'run' });
    expect(tick.statusCode).toBe(200);
    expect(tick.body).toContain('jobs and');
    const [reminder] = await db<{ status: string }[]>`SELECT status FROM notifications WHERE student_id=${studentId} AND template_key='PARENT_FORM_REMINDER' AND channel='WHATSAPP'`;
    expect(reminder?.status).toBe('DELIVERED');
    expect((await postForm('/admin/controls/mock', auth.cookie, auth.csrf, { channel: 'SMS', mode: 'unavailable' })).statusCode).toBe(303);
    expect((await loadConfig(db)).mockProvider.SMS).toBe('unavailable');

    const simulated = await postForm('/admin/simulators/payment', auth.cookie, auth.csrf, {
      student_name: 'Simulated payment', student_phone: '', parent_name: 'Sim Parent', parent_phone: '+919788800055', parent_email: 'simulated@example.test',
      payment_id: 'pay-admin-simulator-1', event_id: 'evt-admin-simulator-1', duplicate: 'yes',
    });
    expect(simulated.statusCode).toBe(200);
    expect(simulated.body).toContain('duplicate response: 200');
    const [simStudent] = await db<{ id: string; actor: string }[]>`
      SELECT s.id, e.actor FROM students s JOIN onboarding_events e ON e.student_id=s.id
       WHERE s.trigger_key='payment:razorpay:pay-admin-simulator-1' AND e.event_type='SIMULATED_PAYMENT'
    `;
    expect(simStudent?.actor).toBe(`admin:${(await db<{ id: string }[]>`SELECT id FROM admin_users WHERE email=${email}`)[0]?.id}`);
    expect((await db<{ count: number }[]>`SELECT count(*)::int AS count FROM students WHERE trigger_key='payment:razorpay:pay-admin-simulator-1'`)[0]?.count).toBe(1);
    const parentPage = await postForm('/admin/simulators/parent-link', auth.cookie, auth.csrf, { student_id: simStudent!.id });
    expect(parentPage.statusCode).toBe(303);
    await withTx((tx) => applyTransition(tx, simStudent!.id, 'FORM_SUBMITTED', 'test:simulator-parent-submit'));
    expect((await postForm('/admin/simulators/app-launch', auth.cookie, auth.csrf, { student_id: simStudent!.id })).statusCode).toBe(303);
    expect((await postForm('/admin/simulators/first-login', auth.cookie, auth.csrf, { student_id: simStudent!.id })).statusCode).toBe(303);
    const simEvents = await db<{ event_type: string; actor: string }[]>`
      SELECT event_type, actor FROM onboarding_events WHERE student_id=${simStudent!.id}
       AND event_type IN ('SIM_PARENT_LINK_OPENED','APP_LAUNCHED','FIRST_LOGIN') ORDER BY id
    `;
    const expectedActor = `admin:${(await db<{ id: string }[]>`SELECT id FROM admin_users WHERE email=${email}`)[0]?.id}`;
    expect(simEvents).toEqual([
      { event_type: 'SIM_PARENT_LINK_OPENED', actor: expectedActor },
      { event_type: 'APP_LAUNCHED', actor: expectedActor },
      { event_type: 'FIRST_LOGIN', actor: expectedActor },
    ]);
    const questionPage = await app.inject({ method: 'GET', url: `/admin/simulators/question?student_id=${simStudent!.id}`, headers: { cookie: auth.cookie } });
    expect(questionPage.statusCode).toBe(200);
    expect(questionPage.body).toContain('Answer next question');
    expect(questionPage.body).toContain('name="answer"');
    const answered = await postForm('/admin/simulators/answer', auth.cookie, auth.csrf, { student_id: simStudent!.id, answer: '"yes"' });
    expect(answered.statusCode).toBe(200);
    expect((await db<{ actor: string }[]>`SELECT actor FROM onboarding_events WHERE student_id=${simStudent!.id} AND event_type='SIMULATED_ANSWER'`)[0]?.actor).toBe(expectedActor);
  });
});

afterAll(async () => { await app.close(); });
