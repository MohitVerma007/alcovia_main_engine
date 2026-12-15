import { afterAll, describe, expect, it, vi } from 'vitest';
import { DateTime } from 'luxon';
import { buildApp } from '../../src/server.js';
import { getDb, withTx } from '../../src/db/client.js';
import { getEnv } from '../../src/config/env.js';
import { startOnboardingTx } from '../../src/domain/onboarding.js';
import { applyTransition } from '../../src/domain/state.js';
import { loadConfig, saveConfigKey } from '../../src/domain/config.js';
import { enqueueOne } from '../../src/domain/notifications/enqueue.js';
import { deliverOne } from '../../src/domain/notifications/deliver.js';
import { setClockTo, advanceClock } from '../../src/lib/clock.js';
import { scheduleJob } from '../../src/domain/jobs/schedule.js';
import { claimJobs, processJob } from '../../src/domain/jobs/engine.js';
import { runTick } from '../../src/worker/tick.js';
import { signedRawBody } from '../../src/http/stage1.js';
import { assertStageMatchesEvents } from '../helpers/assert-stage.js';
import { resetDb } from '../helpers/db.js';
import * as mockProvider from '../../src/providers/mock.js';

const app = buildApp();
const db = getDb();
const env = getEnv();
const appHeaders = { 'x-app-key': env.APP_API_KEY };

async function setIstClock(value: string): Promise<void> {
  await setClockTo(db, DateTime.fromISO(value, { zone: 'Asia/Kolkata' }).toJSDate());
}

async function newStudent(name: string, status: 'PARENT_FORM_PENDING' | 'ACTIVE' = 'PARENT_FORM_PENDING'): Promise<string> {
  const [cro] = await db<{ id: string }[]>`SELECT id FROM cros WHERE active=TRUE ORDER BY id LIMIT 1`;
  if (!cro) throw new Error('Seeded active CRO missing');
  const [parent] = await db<{ id: string }[]>`
    INSERT INTO parents(name,phone,email) VALUES (${`${name} Parent`},${`+919${String(Math.floor(Math.random()*1_000_000_000)).padStart(9,'0')}`},${`${crypto.randomUUID()}@example.test`}) RETURNING id
  `;
  if (!parent) throw new Error('Parent insert returned no row');
  const [student] = await db<{ id: string }[]>`
    INSERT INTO students(name,parent_id,cro_id,status,trigger_type,trigger_key)
    VALUES (${name},${parent.id},${cro.id},${status},'TRIAL',${`e2e:${crypto.randomUUID()}`}) RETURNING id
  `;
  if (!student) throw new Error('Student insert returned no row');
  await db`INSERT INTO onboarding_events(student_id,event_type,from_status,to_status,actor)
           VALUES (${student.id},'TRIAL_GRANTED',NULL,${status},'test:e2e')`;
  return student.id;
}

async function createTriggeredStudent(name: string): Promise<string> {
  return withTx(async (tx) => (await startOnboardingTx(tx, {
    trigger: { type: 'TRIAL', key: `trial:e2e-${crypto.randomUUID()}` },
    contacts: {
      student_name: name, student_phone: '+919900001111', parent_name: `${name} Parent`,
      parent_phone: '+919900001112', parent_email: `${crypto.randomUUID()}@example.test`,
    }, actor: 'test:e2e',
  })).studentId);
}

async function enqueuePhoneMessage(studentId: string, channel: 'WHATSAPP' | 'EMAIL', seq: string): Promise<string> {
  const [student] = await db<{ parentPhone: string; parentEmail: string }[]>`
    SELECT p.phone AS "parentPhone",p.email AS "parentEmail" FROM students s JOIN parents p ON p.id=s.parent_id WHERE s.id=${studentId}
  `;
  if (!student) throw new Error('Student context missing');
  const [now] = await db<{ now: Date }[]>`SELECT virtual_now() AS now`;
  const id = await withTx((tx) => enqueueOne(tx, {
    studentId, role: 'PARENT', channel, recipient: channel === 'EMAIL' ? student.parentEmail : student.parentPhone,
    templateKey: 'PARENT_FORM_LINK', vars: { student_name: 'E2E Student', parent_name: 'E2E Parent', link: `${env.APP_BASE_URL}/parent/sample`, ttl_hours: 72 },
    seq, due: now!.now,
  }));
  if (!id) throw new Error('Notification enqueue unexpectedly deduplicated');
  return id;
}

describe('Task 11A non-negotiables end-to-end', () => {
  it('keeps provider and missing-template failures visible in notification/job attention', async () => {
    await setIstClock('2026-12-15T10:00:00');
    const cases = [
      { name: 'temporary exhausted', channel: 'WHATSAPP' as const, modes: { WHATSAPP: 'temp_fail' as const, SMS: 'unavailable' as const, EMAIL: 'ok' as const }, expected: 'FAILED', reason: 'DELIVERY_FAILED' },
      { name: 'channel unavailable', channel: 'WHATSAPP' as const, modes: { WHATSAPP: 'unavailable' as const, SMS: 'unavailable' as const, EMAIL: 'ok' as const }, expected: 'FAILED', reason: 'DELIVERY_FAILED' },
      { name: 'invalid phone', channel: 'WHATSAPP' as const, modes: { WHATSAPP: 'invalid' as const, SMS: 'ok' as const, EMAIL: 'ok' as const }, expected: 'INVALID_NUMBER', reason: 'INVALID_CONTACT' },
      { name: 'bounced email', channel: 'EMAIL' as const, modes: { WHATSAPP: 'ok' as const, SMS: 'ok' as const, EMAIL: 'bounce' as const }, expected: 'BOUNCED', reason: 'INVALID_CONTACT' },
    ];
    for (const item of cases) {
      const studentId = await newStudent(`Failure ${item.name}`);
      await saveConfigKey(db, 'mock_provider', item.modes);
      const notificationId = await enqueuePhoneMessage(studentId, item.channel, '1');
      await db`UPDATE notifications SET max_attempts=1 WHERE id=${notificationId}`;
      await deliverOne(db);
      // The first temporary failure schedules its retry one minute later.
      await advanceClock(db, 31);
      await deliverOne(db);
      await deliverOne(db);
      const [notification] = await db<{ status: string }[]>`SELECT status FROM notifications WHERE id=${notificationId}`;
      expect(notification?.status).toBe(item.expected);
      const visible = await db<{ source: string; reason: string }[]>`
        SELECT source,reason FROM v_needs_attention WHERE student_id=${studentId}
      `;
      expect(visible.some((row) => row.reason === item.expected)).toBe(true);
      const [student] = await db<{ attention_reason: string | null }[]>`SELECT attention_reason FROM students WHERE id=${studentId}`;
      expect(student?.attention_reason).toBe(item.reason);
    }

    const missingTemplateStudent = await newStudent('Missing template handler');
    const [job] = await db<{ id: string }[]>`
      INSERT INTO scheduled_jobs(student_id,job_type,sequence_no,run_at,original_due_at,max_attempts,payload,dedupe_key)
      VALUES (${missingTemplateStudent},'PARENT_FORM_REMINDER',1,virtual_now(),virtual_now(),1,'{}',${`PARENT_FORM_REMINDER:${missingTemplateStudent}:1`}) RETURNING id
    `;
    await db`DELETE FROM message_templates WHERE key='PARENT_FORM_REMINDER'`;
    const [claimed] = await claimJobs(db, 'e2e-missing-template');
    expect(claimed?.id).toBe(job?.id);
    expect(await processJob(db, claimed!, 'e2e-missing-template')).toBe('failed');
    const failedJob = await db<{ status: string }[]>`SELECT status FROM scheduled_jobs WHERE id=${job!.id}`;
    expect(failedJob[0]?.status).toBe('FAILED');
    const visibleJobFailure = await db<{ source: string; reason: string }[]>`
      SELECT source,reason FROM v_needs_attention WHERE student_id=${missingTemplateStudent}
    `;
    expect(visibleJobFailure).toContainEqual({ source: 'STUDENT_FLAG', reason: 'STUCK' });

    const [exceptionJob] = await db<{ id: string }[]>`
      INSERT INTO scheduled_jobs(student_id,job_type,sequence_no,run_at,original_due_at,max_attempts,payload,dedupe_key)
      VALUES (${missingTemplateStudent},'CRO_ESCALATION',99,virtual_now(),virtual_now(),1,'{}',${`CRO_ESCALATION:${missingTemplateStudent}:99`}) RETURNING id
    `;
    const [exceptionClaim] = await claimJobs(db, 'e2e-handler-exception');
    expect(exceptionClaim?.id).toBe(exceptionJob?.id);
    expect(await processJob(db, exceptionClaim!, 'e2e-handler-exception')).toBe('failed');
    const [exceptionFailure] = await db<{ status: string; last_error: string }[]>`
      SELECT status,last_error FROM scheduled_jobs WHERE id=${exceptionJob!.id}
    `;
    expect(exceptionFailure?.status).toBe('FAILED');
    expect(exceptionFailure?.last_error).toContain('Invalid CRO escalation stages payload');
    const visibleHandlerFailure = await db<{ source: string; reason: string }[]>`
      SELECT source,reason FROM v_needs_attention WHERE student_id=${missingTemplateStudent}
    `;
    expect(visibleHandlerFailure).toContainEqual({ source: 'STUDENT_FLAG', reason: 'STUCK' });
  });

  it('reclaims an abandoned worker lease and commits one job effect', async () => {
    await setIstClock('2026-12-15T10:00:00');
    const studentId = await newStudent('Restart-safe student', 'ACTIVE');
    await db`INSERT INTO activity_logs(student_id,kind,log_date) VALUES (${studentId},'STUDY_LOG','2026-12-15')`;
    const jobId = await withTx((tx) => scheduleJob(tx, {
      studentId, jobType: 'STUDY_LOG_NUDGE', seq: 20261215,
      due: new Date(DateTime.fromISO('2026-12-15T18:00:00',{zone:'Asia/Kolkata'}).toMillis()),
      payload: { phase: 'student', target_date: '2026-12-15' },
    }));
    await db`UPDATE scheduled_jobs SET run_at=virtual_now(),original_due_at=virtual_now() WHERE id=${jobId!}`;
    const [abandoned] = await claimJobs(db, 'crashed-worker');
    expect(abandoned?.id).toBe(jobId);
    await db`UPDATE scheduled_jobs SET locked_until=now()-interval '1 second' WHERE id=${jobId!}`;
    await runTick(db, { workerId: 'recovery-worker' });
    const [finalJob] = await db<{ status: string; attempts: number }[]>`SELECT status,attempts FROM scheduled_jobs WHERE id=${jobId!}`;
    expect(finalJob).toEqual({ status: 'DONE', attempts: 2 });
    const generated = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notifications WHERE student_id=${studentId} AND template_key LIKE 'STUDY_LOG_NUDGE_%'
    `;
    expect(generated[0]?.count).toBe(0);
  });

  it('matches one-worker and five-worker outcomes for a 10-student journey', async () => {
    const runScenario = async (workerIds: string[]) => {
      await resetDb();
      await setIstClock('2026-12-15T10:00:00');
      const ids: string[] = [];
      for (let i = 0; i < 10; i += 1) ids.push(await createTriggeredStudent(`Concurrent journey ${i}`));
      await runTick(db, { workerId: 'seed-delivery' });
      await advanceClock(db, 241);
      const send = vi.spyOn(mockProvider, 'sendViaProvider');
      await Promise.all(workerIds.map((workerId) => runTick(db, { workerId })));
      const providerCalls = send.mock.calls.length;
      send.mockRestore();
      const jobs = await db<{ job_type: string; status: string; count: number }[]>`
        SELECT job_type,status,count(*)::int AS count FROM scheduled_jobs WHERE student_id=ANY(${db.array(ids)}::uuid[]) GROUP BY job_type,status ORDER BY job_type,status
      `;
      const notifications = await db<{ template_key: string; recipient_role: string; channel: string; status: string; count: number }[]>`
        SELECT template_key,recipient_role,channel,status,count(*)::int AS count FROM notifications WHERE student_id=ANY(${db.array(ids)}::uuid[])
        GROUP BY template_key,recipient_role,channel,status ORDER BY template_key,recipient_role,channel,status
      `;
      const [dedupe] = await db<{ total: number; unique_count: number }[]>`
        SELECT count(*)::int AS total,count(DISTINCT dedupe_key)::int AS unique_count FROM notifications WHERE student_id=ANY(${db.array(ids)}::uuid[])
      `;
      return { jobs, notifications, providerCalls, dedupe };
    };
    const solo = await runScenario(['single-worker']);
    const parallel = await runScenario(['worker-1','worker-2','worker-3','worker-4','worker-5']);
    expect(parallel).toEqual(solo);
    expect(parallel.dedupe?.total).toBe(parallel.dedupe?.unique_count);
  }, 120_000);

  it('keeps quiet-hour demo outcomes identical under UTC, IST, and Los Angeles server TZ', async () => {
    const originalTz = process.env.TZ;
    const outcomes: string[] = [];
    try {
      for (const zone of ['UTC', 'Asia/Kolkata', 'America/Los_Angeles']) {
        await resetDb();
        process.env.TZ = zone;
        await setIstClock('2026-12-15T18:00:00');
        const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: `pay-tz-${zone}`, notes: {
          student_name: 'Time Zone Student', student_phone: '9876500001', parent_name: 'Time Zone Parent', parent_phone: '9876500002', parent_email: 'timezone@example.test',
        } } } } });
        const event = await app.inject({ method: 'POST', url: '/api/webhooks/payment', headers: {
          'content-type': 'application/json', 'x-razorpay-event-id': `evt-tz-${zone}`, 'x-razorpay-signature': signedRawBody(raw, env.PAYMENT_WEBHOOK_SECRET),
        }, payload: raw });
        expect(event.statusCode).toBe(201);
        const studentId = event.json<{ studentId: string }>().studentId;
        await app.inject({ method: 'POST', url: '/api/worker/tick', headers: { authorization: `Bearer ${env.ADMIN_API_KEY}` } });
        const [job] = await db<{ run_at: Date; original_due_at: Date }[]>`
          SELECT run_at,original_due_at FROM scheduled_jobs WHERE student_id=${studentId} AND job_type='PARENT_FORM_REMINDER'
        `;
        expect(DateTime.fromJSDate(job!.original_due_at,{zone:'utc'}).setZone('Asia/Kolkata').toFormat('yyyy-LL-dd HH:mm')).toBe('2026-12-15 22:00');
        expect(DateTime.fromJSDate(job!.run_at,{zone:'utc'}).setZone('Asia/Kolkata').toFormat('yyyy-LL-dd HH:mm')).toBe('2026-12-16 08:00');
        await app.inject({ method: 'POST', url: '/api/admin/clock', headers: { authorization: `Bearer ${env.ADMIN_API_KEY}` }, payload: { set_to: '2026-12-16T08:00:00+05:30' } });
        const tick = await app.inject({ method: 'POST', url: '/api/worker/tick', headers: { authorization: `Bearer ${env.ADMIN_API_KEY}` } });
        expect(tick.statusCode).toBe(200);
        const [counts] = await db<{ sent: number; pendingJobs: number }[]>`
          SELECT (SELECT count(*)::int FROM notifications WHERE student_id=${studentId} AND template_key='PARENT_FORM_REMINDER' AND status='DELIVERED') AS sent,
                 (SELECT count(*)::int FROM scheduled_jobs WHERE student_id=${studentId} AND job_type='PARENT_FORM_REMINDER' AND status='PENDING') AS "pendingJobs"
        `;
        outcomes.push(JSON.stringify(counts));
      }
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
    // A parent reminder creates both a phone message and an independent email.
    expect(outcomes).toEqual(['{"sent":2,"pendingJobs":1}','{"sent":2,"pendingJobs":1}','{"sent":2,"pendingJobs":1}']);
  }, 60_000);

  it('protects parent links and preserves stage/event and reminder-stage invariants across varied journeys', async () => {
    await setIstClock('2026-12-15T10:00:00');
    const owner = await createTriggeredStudent('Link Owner');
    const other = await createTriggeredStudent('Other Student Secret');
    const [tokenRow] = await db<{ id: string; token_hash: string; serialized: string }[]>`
      SELECT id,token_hash,to_jsonb(t)::text AS serialized FROM onboarding_tokens t WHERE student_id=${owner} ORDER BY created_at DESC LIMIT 1
    `;
    if (!tokenRow) throw new Error('Initial onboarding token missing');
    const { deriveLink } = await import('../../src/domain/tokens.js');
    const token = deriveLink(tokenRow.id).split('/').at(-1)!;
    expect(tokenRow.serialized).not.toContain(token);
    const page = await app.inject({ method: 'GET', url: `/parent/${token}` });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Welcome to Alcovia, Link');
    expect(page.body).not.toContain('Other Student Secret');
    const foreign = await app.inject({ method: 'GET', url: `/parent/${'a'.repeat(43)}` });
    expect(foreign.statusCode).toBe(404);
    expect(other).not.toBe(owner);

    for (const [name, state] of [['Expired Owner', 'expired'], ['Used Owner', 'used'], ['Revoked Owner', 'revoked']] as const) {
      const studentId = await createTriggeredStudent(name);
      const [storedToken] = await db<{ id: string }[]>`
        SELECT id FROM onboarding_tokens WHERE student_id=${studentId} ORDER BY created_at DESC LIMIT 1
      `;
      if (!storedToken) throw new Error(`${state} test token missing`);
      const tokenValue = deriveLink(storedToken.id).split('/').at(-1)!;
      if (state === 'expired') await db`UPDATE onboarding_tokens SET expires_at=virtual_now()-interval '1 second' WHERE id=${storedToken.id}`;
      if (state === 'used') await db`UPDATE onboarding_tokens SET used_at=virtual_now() WHERE id=${storedToken.id}`;
      if (state === 'revoked') await db`UPDATE onboarding_tokens SET revoked_at=virtual_now() WHERE id=${storedToken.id}`;
      const unavailable = await app.inject({ method: 'GET', url: `/parent/${tokenValue}` });
      expect(unavailable.statusCode).toBe(404);
      expect(unavailable.body).not.toContain(name);
    }
    const rateLimited = await Promise.all(Array.from({ length: 31 }, () =>
      app.inject({ method: 'GET', url: `/api/parent/${token}` })));
    expect(rateLimited.some((response) => response.statusCode === 429)).toBe(true);

    let randomState = 173;
    for (let index = 0; index < 24; index += 1) {
      const studentId = await createTriggeredStudent(`Invariant ${index}`);
      const transitions = ['FORM_SUBMITTED','APP_LAUNCHED','FIRST_LOGIN','QUESTIONS_COMPLETED','MONITORING_STARTED'] as const;
      randomState = (randomState * 48271) % 2_147_483_647;
      const length = randomState % (transitions.length + 1);
      for (const transition of transitions.slice(0, length)) {
        const result = await withTx((tx) => applyTransition(tx, studentId, transition, 'test:e2e'));
        expect(result.applied).toBe(true);
      }
    }
    await assertStageMatchesEvents();
    const invalidReminderJobs = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM scheduled_jobs j JOIN students s ON s.id=j.student_id
       WHERE j.status IN ('PENDING','PROCESSING') AND (
         (j.job_type='PARENT_FORM_REMINDER' AND s.status<>'PARENT_FORM_PENDING') OR
         (j.job_type='APP_INSTALL_REMINDER' AND s.status NOT IN ('APP_INSTALL_PENDING','APP_INSTALLED')) OR
         (j.job_type='CRO_ESCALATION' AND s.status NOT IN ('PARENT_FORM_PENDING','APP_INSTALL_PENDING','APP_INSTALLED'))
       )
    `;
    expect(invalidReminderJobs[0]?.count).toBe(0);
  }, 60_000);
});

afterAll(async () => { await app.close(); });
