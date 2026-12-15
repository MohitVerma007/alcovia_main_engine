import { afterAll, describe, expect, it } from 'vitest';
import { performance } from 'node:perf_hooks';
import { DateTime } from 'luxon';
import { getDb } from '../../src/db/client.js';
import { setClockTo } from '../../src/lib/clock.js';
import { runTick } from '../../src/worker/tick.js';
import { buildApp } from '../../src/server.js';
import * as mockProvider from '../../src/providers/mock.js';
import { vi } from 'vitest';

const app = buildApp();
const db = getDb();
const STUDENTS = 2_000;
const MAX_COMPLETION_MS = 120_000;

describe('Task 11A scale smoke', () => {
  it('drains 2,000 students with jobs and notifications within budget using idx_jobs_due', async () => {
    await setClockTo(db, DateTime.fromISO('2026-12-15T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
    await db`
      WITH numbers AS (SELECT generate_series(1, ${STUDENTS}) AS n),
      inserted_parents AS (
        INSERT INTO parents(name,phone,email)
        SELECT 'Scale Parent ' || lpad(n::text,5,'0'), '+919' || lpad(n::text,9,'0'), 'scale-' || n || '@example.test'
        FROM numbers RETURNING id,name,email
      ),
      inserted_students AS (
        INSERT INTO students(name,phone,parent_id,cro_id,status,trigger_type,trigger_key,last_activity_at)
        SELECT 'Scale Student ' || split_part(p.name,' ',3), '+918' || lpad(row_number() OVER (ORDER BY p.name)::text,9,'0'), p.id,
               (SELECT id FROM cros WHERE active=TRUE ORDER BY id LIMIT 1), 'ACTIVE', 'TRIAL', 'scale:' || p.name, virtual_now()
        FROM inserted_parents p RETURNING id,name,status
      )
      INSERT INTO onboarding_events(student_id,event_type,from_status,to_status,actor)
      SELECT id,'MONITORING_STARTED','ONBOARDED','ACTIVE','test:scale' FROM inserted_students
    `;
    await db`
      INSERT INTO activity_logs(student_id,kind,log_date)
      SELECT id,'STUDY_LOG','2026-12-15'::date FROM students WHERE trigger_key LIKE 'scale:%'
    `;
    await db`
      INSERT INTO scheduled_jobs(student_id,job_type,sequence_no,run_at,original_due_at,payload,dedupe_key)
      SELECT id,'STUDY_LOG_NUDGE',20261215,virtual_now(),virtual_now(),
             '{"phase":"student","target_date":"2026-12-15"}'::jsonb,
             'STUDY_LOG_NUDGE:' || id || ':20261215'
        FROM students WHERE trigger_key LIKE 'scale:%'
    `;
    await db`
      INSERT INTO scheduled_jobs(student_id,job_type,sequence_no,run_at,original_due_at,payload,dedupe_key)
      SELECT s.id,'STUDY_LOG_NUDGE',20261215 + day,
             virtual_now() + make_interval(days => day), virtual_now() + make_interval(days => day),
             jsonb_build_object('phase','student','target_date',to_char((virtual_now() + make_interval(days => day))::date,'YYYY-MM-DD')),
             'STUDY_LOG_NUDGE:' || s.id || ':' || (20261215 + day)
        FROM students s CROSS JOIN generate_series(1,5) AS day WHERE s.trigger_key LIKE 'scale:%'
    `;
    await db`
      INSERT INTO notifications(student_id,recipient_role,channel,recipient,template_key,body,vars,status,max_attempts,next_attempt_at,dedupe_key)
      SELECT s.id,'PARENT','EMAIL',p.email,'STUDY_LOG_NUDGE_PARENT','Scale smoke message','{}'::jsonb,'PENDING',1,virtual_now(),s.id || ':SCALE_SMOKE:1:PARENT:EMAIL'
        FROM students s JOIN parents p ON p.id=s.parent_id WHERE s.trigger_key LIKE 'scale:%'
    `;
    await db`ANALYZE scheduled_jobs`;
    await db`ANALYZE students`;

    const planRows = await db.unsafe(`EXPLAIN (COSTS OFF)
      SELECT candidate.id
        FROM scheduled_jobs AS candidate
        JOIN students AS student ON student.id = candidate.student_id
       WHERE student.automation_paused = FALSE
         AND ((candidate.status = 'PENDING' AND candidate.run_at <= virtual_now())
           OR (candidate.status = 'PROCESSING' AND candidate.locked_until < now()))
       ORDER BY candidate.run_at, candidate.created_at, candidate.id
       LIMIT 20 FOR UPDATE OF candidate SKIP LOCKED`);
    const plan = planRows.map((row) => Object.values(row).join(' ')).join('\n');
    expect(plan).toContain('idx_jobs_due');

    let sendCount = 0;
    const send = vi.spyOn(mockProvider, 'sendViaProvider').mockImplementation(async () => {
      sendCount += 1;
      return { ok: true, providerMessageId: `scale-${sendCount}` };
    });
    const started = performance.now();
    let tickCount = 0;
    let dueJobs = STUDENTS;
    while (dueJobs > 0 && tickCount < 8) {
      await runTick(db, { workerId: `scale-worker-${tickCount}` });
      tickCount += 1;
      const [remaining] = await db<{ count: number }[]>`
        SELECT count(*)::int AS count FROM scheduled_jobs
         WHERE job_type='STUDY_LOG_NUDGE' AND run_at <= virtual_now() AND status IN ('PENDING','PROCESSING')
           AND student_id IN (SELECT id FROM students WHERE trigger_key LIKE 'scale:%')
      `;
      dueJobs = remaining?.count ?? 0;
    }
    const elapsedMs = performance.now() - started;
    send.mockRestore();

    expect(dueJobs).toBe(0);
    expect(tickCount).toBeLessThanOrEqual(8);
    expect(elapsedMs).toBeLessThan(MAX_COMPLETION_MS);
    expect(sendCount).toBe(STUDENTS);
    const [completedJobs] = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM scheduled_jobs
       WHERE job_type='STUDY_LOG_NUDGE' AND sequence_no=20261215 AND status='DONE'
         AND student_id IN (SELECT id FROM students WHERE trigger_key LIKE 'scale:%')
    `;
    const [deliveredNotifications] = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notifications WHERE dedupe_key LIKE '%:SCALE_SMOKE:1:PARENT:EMAIL' AND status='DELIVERED'
    `;
    expect(completedJobs?.count).toBe(STUDENTS);
    expect(deliveredNotifications?.count).toBe(STUDENTS);
  }, 180_000);
});

afterAll(async () => { await app.close(); });
