import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { buildApp } from '../src/server.js';
import { getDb } from '../src/db/client.js';
import { getEnv } from '../src/config/env.js';
import { claimJobs, LeaseLost, processJob, registerHandler, type Job } from '../src/domain/jobs/engine.js';
import { advanceClock, dbNow, setClockTo } from '../src/lib/clock.js';

const app = buildApp();
const db = getDb();

async function studentFixture(options: { paused?: boolean } = {}): Promise<string> {
  const [cro] = await db<{ id: string }[]>`SELECT id FROM cros WHERE active = TRUE LIMIT 1`;
  if (!cro) throw new Error('Seeded CRO is missing');
  const [parent] = await db<{ id: string }[]>`
    INSERT INTO parents (name, phone, email) VALUES ('Job Parent', '+919877700001', 'job-parent@example.test') RETURNING id
  `;
  if (!parent) throw new Error('Parent insert failed');
  const [student] = await db<{ id: string }[]>`
    INSERT INTO students (name, parent_id, cro_id, trigger_type, trigger_key, automation_paused)
    VALUES ('Job Student', ${parent.id}, ${cro.id}, 'TRIAL', ${`job:${crypto.randomUUID()}`}, ${options.paused ?? false})
    RETURNING id
  `;
  if (!student) throw new Error('Student insert failed');
  return student.id;
}

async function insertJob(
  studentId: string,
  jobType: Job['jobType'],
  options: { due?: Date; maxAttempts?: number; payload?: Record<string, unknown> } = {},
): Promise<string> {
  const now = await dbNow(db);
  const due = options.due ?? now;
  const [job] = await db<{ id: string }[]>`
    INSERT INTO scheduled_jobs (student_id, job_type, sequence_no, run_at, original_due_at, max_attempts, payload, dedupe_key)
    VALUES (
      ${studentId}, ${jobType}, 1, ${due}, ${due}, ${options.maxAttempts ?? 5},
      ${db.json((options.payload ?? {}) as Parameters<typeof db.json>[0])}, ${`${jobType}:${studentId}:test-${crypto.randomUUID()}`}
    ) RETURNING id
  `;
  if (!job) throw new Error('Job insert failed');
  return job.id;
}

beforeAll(() => {
  registerHandler('STUCK_CHECK', async (tx, job) => {
    await tx`INSERT INTO onboarding_events (student_id, event_type, actor, metadata)
             VALUES (${job.studentId}, 'JOB_TEST_EFFECT', 'test', ${tx.json({ job: job.id })})`;
    return 'done';
  });
  registerHandler('SESSION_NOTIFY', async (tx, job) => {
    if (job.payload.lease_thief === true) {
      await tx`INSERT INTO onboarding_events (student_id, event_type, actor, metadata)
               VALUES (${job.studentId}, 'JOB_TEST_STALE_EFFECT', 'test', ${tx.json({ job: job.id })})`;
      await tx`UPDATE scheduled_jobs SET locked_by = 'lease-thief' WHERE id = ${job.id}`;
      return 'done';
    }
    throw new Error('simulated handler failure');
  });
});

describe('durable job engine', () => {
  it('claims only virtually due jobs and installs a real-time two-minute lease', async () => {
    const studentId = await studentFixture();
    await setClockTo(db, DateTime.fromISO('2026-12-14T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    const due = new Date((await dbNow(db)).getTime() + 60_000);
    const jobId = await insertJob(studentId, 'STUCK_CHECK', { due });
    expect(await claimJobs(db, 'worker-not-due')).toEqual([]);
    await advanceClock(db, 1);
    const [job] = await claimJobs(db, 'worker-due');
    expect(job).toMatchObject({ id: jobId, status: 'PROCESSING', attempts: 1, lockedBy: 'worker-due' });
    const [lease] = await db<{ leaseIsLive: boolean; leaseWithinTwoMinutes: boolean }[]>`
      SELECT locked_until > now() AS "leaseIsLive",
             locked_until <= now() + interval '2 minutes' AS "leaseWithinTwoMinutes"
        FROM scheduled_jobs WHERE id = ${jobId}
    `;
    expect(lease).toEqual({ leaseIsLive: true, leaseWithinTwoMinutes: true });
  });

  it('never gives one pending job to concurrent claimers', async () => {
    const studentId = await studentFixture();
    await insertJob(studentId, 'STUCK_CHECK');
    const [first, second] = await Promise.all([claimJobs(db, 'parallel-a'), claimJobs(db, 'parallel-b')]);
    const ids = [...first, ...second].map(({ id }) => id);
    expect(ids).toHaveLength(1);
    expect(new Set(ids).size).toBe(1);
  });

  it('reclaims an expired real-time lease and commits its effect once', async () => {
    const studentId = await studentFixture();
    const jobId = await insertJob(studentId, 'STUCK_CHECK');
    expect((await claimJobs(db, 'crashed-worker'))[0]?.id).toBe(jobId);
    await db`UPDATE scheduled_jobs SET locked_until = now() - interval '1 second' WHERE id = ${jobId}`;
    const [reclaimed] = await claimJobs(db, 'recovery-worker');
    expect(reclaimed).toMatchObject({ id: jobId, attempts: 2, lockedBy: 'recovery-worker' });
    expect(await processJob(db, reclaimed!, 'recovery-worker')).toBe('done');
    const [result] = await db<{ status: string; effects: number }[]>`
      SELECT j.status, (SELECT count(*)::int FROM onboarding_events WHERE event_type = 'JOB_TEST_EFFECT') AS effects
        FROM scheduled_jobs j WHERE j.id = ${jobId}
    `;
    expect(result).toEqual({ status: 'DONE', effects: 1 });
  });

  it('rolls back handler effects when the worker loses its lease before completion', async () => {
    const studentId = await studentFixture();
    const jobId = await insertJob(studentId, 'SESSION_NOTIFY', { payload: { lease_thief: true } });
    const [job] = await claimJobs(db, 'stale-worker');
    await expect(processJob(db, job!, 'stale-worker')).rejects.toBeInstanceOf(LeaseLost);
    const [result] = await db<{ status: string; locked_by: string; effects: number }[]>`
      SELECT status, locked_by,
             (SELECT count(*)::int FROM onboarding_events WHERE event_type = 'JOB_TEST_STALE_EFFECT') AS effects
        FROM scheduled_jobs WHERE id = ${jobId}
    `;
    expect(result).toEqual({ status: 'PROCESSING', locked_by: 'stale-worker', effects: 0 });
  });

  it('retries handler errors with exponential delay then fails and marks STUCK attention', async () => {
    const studentId = await studentFixture();
    const jobId = await insertJob(studentId, 'SESSION_NOTIFY', { maxAttempts: 2 });
    let [job] = await claimJobs(db, 'failing-worker');
    expect(await processJob(db, job!, 'failing-worker')).toBe('retry');
    let [row] = await db<{ status: string; attempts: number; last_error: string; run_at: Date }[]>`
      SELECT status, attempts, last_error, run_at FROM scheduled_jobs WHERE id = ${jobId}
    `;
    expect(row).toMatchObject({ status: 'PENDING', attempts: 1, last_error: 'simulated handler failure' });
    const [backoff] = await db<{ delaySeconds: number }[]>`
      SELECT extract(epoch FROM (run_at - virtual_now()))::int AS "delaySeconds"
        FROM scheduled_jobs WHERE id = ${jobId}
    `;
    expect(backoff?.delaySeconds).toBe(120);
    await advanceClock(db, 2);
    [job] = await claimJobs(db, 'failing-worker');
    expect(job?.attempts).toBe(2);
    expect(await processJob(db, job!, 'failing-worker')).toBe('failed');
    const [failedRow] = await db<{ status: string; attempts: number; last_error: string }[]>`
      SELECT status, attempts, last_error FROM scheduled_jobs WHERE id = ${jobId}
    `;
    const [attention] = await db<{ needs_attention: boolean; attention_reason: string }[]>`
      SELECT needs_attention, attention_reason FROM students WHERE id = ${studentId}
    `;
    expect(failedRow).toMatchObject({ status: 'FAILED', attempts: 2, last_error: 'simulated handler failure' });
    expect(attention).toEqual({ needs_attention: true, attention_reason: 'STUCK' });
  });

  it('does not claim paused students and claims the job after automation resumes', async () => {
    const studentId = await studentFixture({ paused: true });
    const jobId = await insertJob(studentId, 'STUCK_CHECK');
    expect(await claimJobs(db, 'paused-check')).toEqual([]);
    await db`UPDATE students SET automation_paused = FALSE WHERE id = ${studentId}`;
    expect((await claimJobs(db, 'resumed-worker'))[0]).toMatchObject({ id: jobId, lockedBy: 'resumed-worker' });
  });
});

describe('worker and virtual clock routes', () => {
  const auth = { authorization: `Bearer ${getEnv().ADMIN_API_KEY}` };

  it('requires admin authentication for worker tick and clock routes', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/worker/tick' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/admin/clock' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/admin/clock', payload: { reset: true } })).statusCode).toBe(401);
  });

  it('ticks successfully and clock changes are authenticated, validated, and cumulative', async () => {
    const tick = await app.inject({ method: 'POST', url: '/api/worker/tick', headers: auth });
    expect(tick.statusCode).toBe(200);
    expect(tick.json()).toMatchObject({ jobsProcessed: 0, notificationsProcessed: 0 });
    const start = await app.inject({ method: 'GET', url: '/api/admin/clock', headers: auth });
    expect(start.statusCode).toBe(200);
    const first = await app.inject({ method: 'POST', url: '/api/admin/clock', headers: auth, payload: { advance_minutes: 15 } });
    const firstClock = first.json<{ virtualNow: string }>();
    const second = await app.inject({ method: 'POST', url: '/api/admin/clock', headers: auth, payload: { advance_minutes: 30 } });
    const secondClock = second.json<{ virtualNow: string }>();
    const cumulativeAdvance = Date.parse(secondClock.virtualNow) - Date.parse(firstClock.virtualNow);
    expect(cumulativeAdvance).toBeGreaterThanOrEqual(30 * 60_000);
    expect(cumulativeAdvance).toBeLessThan(30 * 60_000 + 10_000);
    expect((await app.inject({ method: 'POST', url: '/api/admin/clock', headers: auth, payload: { set_to: 'not-iso' } })).statusCode).toBe(400);
    const reset = await app.inject({ method: 'POST', url: '/api/admin/clock', headers: auth, payload: { reset: true } });
    expect(reset.statusCode).toBe(200);
    expect(reset.json<{ offsetSeconds: number }>().offsetSeconds).toBe(0);
  });
});

afterAll(async () => {
  await app.close();
});
