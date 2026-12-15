import { afterAll, describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { buildApp } from '../src/server.js';
import { getDb, withTx } from '../src/db/client.js';
import { getEnv } from '../src/config/env.js';
import { hashPassword } from '../src/admin/auth.js';
import { startOnboardingTx } from '../src/domain/onboarding.js';
import { applyTransition } from '../src/domain/state.js';
import { advanceClock, setClockTo } from '../src/lib/clock.js';
import { assertStageMatchesEvents } from './helpers/assert-stage.js';

const app = buildApp();
const db = getDb();
const email = 'operator@example.test';
const password = 'Correct-Horse-Battery-17';

async function addAdmin(): Promise<void> {
  await db`INSERT INTO admin_users (email, password_hash) VALUES (${email}, ${await hashPassword(password)})`;
}

function cookies(response: { headers: { 'set-cookie'?: unknown } }): { session: string; csrf: string; header: string } {
  const setCookie = response.headers['set-cookie'];
  const entries = (Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [])
    .filter((entry): entry is string => typeof entry === 'string');
  const session = entries.find((entry) => entry.startsWith('alcovia_admin_session='))?.split(';')[0];
  const csrf = entries.find((entry) => entry.startsWith('alcovia_admin_csrf='))?.split(';')[0];
  if (!session || !csrf) throw new Error('Login did not issue session and CSRF cookies');
  return { session, csrf, header: `${session}; ${csrf}` };
}

async function login(): Promise<{ session: string; csrf: string; header: string }> {
  const response = await app.inject({
    method: 'POST', url: '/admin/login', payload: { email, password },
  });
  expect(response.statusCode).toBe(303);
  return cookies(response);
}

async function createJourney(name = 'Admin Journey Student'): Promise<string> {
  const student = await withTx((tx) => startOnboardingTx(tx, {
    trigger: { type: 'TRIAL', key: `trial:admin-${crypto.randomUUID()}` },
    contacts: {
      student_name: name, student_phone: '+919876500111', parent_name: 'Admin Journey Parent',
      parent_phone: '+919876500112', parent_email: 'journey-parent@example.test',
    },
    actor: 'test:admin-journey',
  }));
  await withTx(async (tx) => {
    for (const event of ['FORM_SUBMITTED', 'APP_LAUNCHED', 'FIRST_LOGIN', 'QUESTIONS_COMPLETED', 'MONITORING_STARTED'] as const) {
      const result = await applyTransition(tx, student.studentId, event, 'test:admin-journey');
      expect(result.applied).toBe(true);
    }
  });
  return student.studentId;
}

async function createPipelineRows(count: number): Promise<string[]> {
  const statuses = ['PARENT_FORM_PENDING', 'APP_INSTALL_PENDING', 'APP_INSTALLED', 'QUESTIONS_IN_PROGRESS', 'ONBOARDED', 'ACTIVE'];
  return withTx(async (tx) => {
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const [parent] = await tx<{ id: string }[]>`
        INSERT INTO parents (name, phone, email)
        VALUES (${`Pipeline Parent ${index}`}, ${`+919${String(index).padStart(9, '0')}`}, ${`parent-${index}@example.test`}) RETURNING id
      `;
      const status = statuses[index % statuses.length]!;
      const triggerType = index % 2 === 0 ? 'PAYMENT' : 'TRIAL';
      const key = `${triggerType === 'PAYMENT' ? 'payment:admin' : 'trial:admin'}-${index}`;
      const [student] = await tx<{ id: string }[]>`
        INSERT INTO students (name, phone, parent_id, cro_id, status, trigger_type, trigger_key,
                              needs_attention, attention_reason, automation_paused)
        VALUES (${`Pipeline Student ${String(index).padStart(3, '0')}`}, ${`+919${String(index + 100).padStart(9, '0')}`},
                ${parent!.id}, (SELECT id FROM cros WHERE active = TRUE LIMIT 1), ${status}, ${triggerType}, ${key},
                ${index === 2}, ${index === 2 ? 'DELIVERY_FAILED' : null}, ${index === 1})
        RETURNING id
      `;
      await tx`
        INSERT INTO onboarding_events (student_id, event_type, from_status, to_status, actor)
        VALUES (${student!.id}, ${triggerType === 'PAYMENT' ? 'PAYMENT_SUCCEEDED' : 'TRIAL_GRANTED'}, NULL, ${status}, 'test:pipeline')
      `;
      ids.push(student!.id);
    }
    return ids;
  });
}

describe('Task 08 admin Phase A', () => {
  it('redirects unauthenticated pages, rejects API calls, checks passwords, signs cookies and enforces CSRF', async () => {
    expect((await app.inject({ method: 'GET', url: '/admin' })).statusCode).toBe(302);
    expect((await app.inject({ method: 'GET', url: '/admin' })).headers.location).toBe('/admin/login');
    expect((await app.inject({ method: 'GET', url: '/api/admin/clock' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/worker/tick' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/admin/login' })).statusCode).toBe(200);

    await addAdmin();
    const wrong = await app.inject({ method: 'POST', url: '/admin/login', payload: { email, password: 'incorrect-password' } });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.body).toContain('Email or password is incorrect');
    const session = await login();
    expect(session.session).toContain('alcovia_admin_session=');
    expect((await app.inject({ method: 'GET', url: '/admin', headers: { cookie: session.header } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/admin/clock', headers: { cookie: session.header }, payload: { advance_minutes: 1 } })).statusCode).toBe(403);
    const csrfOk = await app.inject({
      method: 'POST', url: '/api/admin/clock', headers: { cookie: session.header, 'x-csrf-token': session.csrf.split('=')[1] },
      payload: { advance_minutes: 0 },
    });
    expect(csrfOk.statusCode).toBe(200);

    const token = session.session.slice('alcovia_admin_session='.length);
    const tampered = `${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}`;
    const rejected = await app.inject({ method: 'GET', url: '/admin', headers: { cookie: `alcovia_admin_session=${tampered}; ${session.csrf}` } });
    expect(rejected.statusCode).toBe(302);
    const logout = await app.inject({
      method: 'POST', url: '/admin/logout', headers: { cookie: session.header, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: session.csrf.split('=')[1]! }).toString(),
    });
    expect(logout.statusCode, logout.body).toBe(303);
  });

  it('renders pipeline stages, virtual-clock time in stage, escaped names, filters, counts and pagination', async () => {
    await addAdmin();
    await setClockTo(db, DateTime.fromISO('2026-12-15T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const journeyId = await createJourney('<script>alert("ops")</script> Admin');
    await advanceClock(db, 125);
    await assertStageMatchesEvents([journeyId]);
    const rows = await createPipelineRows(52);
    expect(rows).toHaveLength(52);
    await assertStageMatchesEvents();
    const session = await login();

    const pipeline = await app.inject({ method: 'GET', url: '/admin?search=%3Cscript%3E', headers: { cookie: session.header } });
    expect(pipeline.statusCode).toBe(200);
    expect(pipeline.body).toContain('&lt;script&gt;alert(&quot;ops&quot;)&lt;/script&gt; Admin');
    expect(pipeline.body).not.toContain('<script>alert("ops")</script>');
    expect(pipeline.body).toContain('ACTIVE');
    expect(pipeline.body).toContain('in stage for 2h 5m');
    expect(pipeline.body).not.toContain('stuck for');

    const detail = await app.inject({ method: 'GET', url: `/admin/students/${journeyId}`, headers: { cookie: session.header } });
    expect(detail.statusCode).toBe(200);
    expect(detail.body).toContain('Time in stage</span><br><strong>in stage for 2h 5m');
    expect(detail.body).toContain('Attention</span><br><strong>None');
    expect(detail.body).not.toContain('stuck for');

    const attention = await app.inject({ method: 'GET', url: '/admin/attention', headers: { cookie: session.header } });
    expect(attention.statusCode).toBe(200);
    expect(attention.body).not.toContain('&lt;script&gt;alert');

    const filtered = await app.inject({ method: 'GET', url: '/admin?stage=APP_INSTALLED&attention=yes', headers: { cookie: session.header } });
    expect(filtered.statusCode).toBe(200);
    expect(filtered.body).toContain('Pipeline Student 002');
    expect(filtered.body).not.toContain('Pipeline Student 001');
    const triggerFiltered = await app.inject({ method: 'GET', url: '/admin?trigger=TRIAL&paused=yes', headers: { cookie: session.header } });
    expect(triggerFiltered.body).toContain('Pipeline Student 001');
    const emailSearch = await app.inject({ method: 'GET', url: '/admin?search=parent-2%40example.test', headers: { cookie: session.header } });
    expect(emailSearch.body).toContain('Pipeline Student 002');

    const firstPage = await app.inject({ method: 'GET', url: '/admin?page=1', headers: { cookie: session.header } });
    const secondPage = await app.inject({ method: 'GET', url: '/admin?page=2', headers: { cookie: session.header } });
    expect(firstPage.body).toContain('Showing 1–50 of 53');
    expect(secondPage.body).toContain('Showing 51–53 of 53');
  });

  it('shows a student header, event timeline, jobs, form summary and never reveals a raw parent token', async () => {
    await addAdmin();
    const studentId = await withTx((tx) => startOnboardingTx(tx, {
      trigger: { type: 'TRIAL', key: `trial:detail-${crypto.randomUUID()}` },
      contacts: {
        student_name: '<img src=x onerror=alert(1)> Detail', student_phone: '+919876500221',
        parent_name: 'Detail Parent', parent_phone: '+919876500222', parent_email: 'detail@example.test',
      },
      actor: 'test:detail',
    })).then(({ studentId: id }) => id);
    const [tokenMessage] = await db<{ body: string }[]>`
      SELECT body FROM notifications WHERE student_id=${studentId} AND template_key='PARENT_FORM_LINK' AND channel='WHATSAPP' LIMIT 1
    `;
    const rawToken = tokenMessage?.body.match(/\/parent\/([A-Za-z0-9_-]{43})/)?.[1];
    expect(rawToken).toBeTruthy();
    await withTx(async (tx) => {
      expect((await applyTransition(tx, studentId, 'FORM_SUBMITTED', 'test:detail')).applied).toBe(true);
      await tx`INSERT INTO parent_form_submissions (student_id, token_id, student_phone, data)
        SELECT ${studentId}, id, '+919876500223', ${tx.json({ note: '<svg onload=alert(1)>' })}
          FROM onboarding_tokens WHERE student_id=${studentId} LIMIT 1`;
    });
    const session = await login();
    const detail = await app.inject({ method: 'GET', url: `/admin/students/${studentId}`, headers: { cookie: session.header } });
    expect(detail.statusCode).toBe(200);
    expect(detail.body).toContain('&lt;img src=x onerror=alert(1)&gt; Detail');
    expect(detail.body).toContain('FORM_SUBMITTED');
    expect(detail.body).toContain('PARENT_FORM_REMINDER');
    expect(detail.body).toContain('&lt;svg onload=alert(1)&gt;');
    expect(detail.body).not.toContain(rawToken!);
    expect((await app.inject({ method: 'GET', url: '/admin/students/not-a-uuid', headers: { cookie: session.header } })).statusCode).toBe(404);
  });

  it('limits repeated sign-in attempts', async () => {
    await addAdmin();
    const responses = await Promise.all(Array.from({ length: 24 }, () => app.inject({
      method: 'POST', url: '/admin/login', payload: { email, password: 'wrong-password' },
    })));
    expect(responses.some(({ statusCode }) => statusCode === 429)).toBe(true);
  });
});

afterAll(async () => {
  await app.close();
});
