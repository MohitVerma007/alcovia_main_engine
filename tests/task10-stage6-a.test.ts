import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { buildApp } from '../src/server.js';
import { closeDb, getDb, withTx } from '../src/db/client.js';
import { resetDb } from './helpers/db.js';
import { setClockTo, advanceClock } from '../src/lib/clock.js';
import { startOnboardingTx } from '../src/domain/onboarding.js';
import { scheduleJob } from '../src/domain/jobs/schedule.js';
import { runTick } from '../src/worker/tick.js';
import { getEnv } from '../src/config/env.js';

const app = buildApp();
const db = getDb();
const appHeaders = {'x-app-key':getEnv().APP_API_KEY};

async function createStudent(name: string, status = 'ACTIVE'): Promise<string> {
  const result = await withTx((tx) => startOnboardingTx(tx, {
    trigger: {type:'TRIAL',key:`trial:task10-${crypto.randomUUID()}`},
    contacts: {student_name:name,student_phone:'+919911112222',parent_name:`${name} Parent`,parent_phone:'+919911112223',parent_email:`${crypto.randomUUID()}@example.test`},
    actor:'test:task10',
  }));
  if (status !== 'PARENT_FORM_PENDING') await db`UPDATE students SET status=${status},status_changed_at=virtual_now() WHERE id=${result.studentId}`;
  return result.studentId;
}

async function postActivity(studentId: string, kind: string, extra: Record<string,unknown> = {}) {
  return app.inject({method:'POST',url:'/api/app/activity',headers:appHeaders,payload:{student_id:studentId,kind,...extra}});
}

async function scheduleStudyNudge(studentId: string, date = '2026-12-15') {
  const key = Number(date.replaceAll('-',''));
  const due = DateTime.fromISO(`${date}T18:00:00`,{zone:'Asia/Kolkata'}).toJSDate();
  await withTx((tx) => scheduleJob(tx,{studentId,jobType:'STUDY_LOG_NUDGE',seq:key,due,payload:{phase:'student',target_date:date}}));
}

async function setClock(at: string): Promise<void> {
  await setClockTo(db,DateTime.fromISO(at,{zone:'Asia/Kolkata'}).toJSDate());
}

beforeEach(async () => {
  await resetDb();
  await setClock('2026-12-15T10:00:00');
});
afterAll(async () => {await app.close();await closeDb();});

describe('Task 10 Phase A monitoring and study log nudges', () => {
  it('flags only unpaused past-threshold students and does so once', async () => {
    const old = await createStudent('Old pending','PARENT_FORM_PENDING');
    const fresh = await createStudent('Fresh pending','PARENT_FORM_PENDING');
    const paused = await createStudent('Paused pending','PARENT_FORM_PENDING');
    const attention = await createStudent('Already flagged','PARENT_FORM_PENDING');
    await db`UPDATE students SET status_changed_at=virtual_now()-interval '25 hours' WHERE id IN (${old},${paused},${attention})`;
    await db`UPDATE students SET status_changed_at=virtual_now()-interval '23 hours' WHERE id=${fresh}`;
    await db`UPDATE students SET automation_paused=TRUE WHERE id=${paused}`;
    await db`UPDATE students SET needs_attention=TRUE,attention_reason='DELIVERY_FAILED',attention_since=virtual_now() WHERE id=${attention}`;
    await runTick(db,{workerId:'test:stuck-sweep'});
    const rows = await db<{id:string;needs_attention:boolean;attention_reason:string|null}[]>`SELECT id,needs_attention,attention_reason FROM students WHERE id IN (${old},${fresh},${paused},${attention}) ORDER BY id`;
    expect(rows.find((r)=>r.id===old)).toMatchObject({needs_attention:true,attention_reason:'STUCK'});
    expect(rows.find((r)=>r.id===fresh)?.needs_attention).toBe(false);
    expect(rows.find((r)=>r.id===paused)?.needs_attention).toBe(false);
    expect(rows.find((r)=>r.id===attention)?.attention_reason).toBe('DELIVERY_FAILED');
    await runTick(db,{workerId:'test:stuck-sweep-again'});
    expect((await db<{count:number}[]>`SELECT count(*)::int AS count FROM students WHERE id=${old} AND attention_reason='STUCK'`)[0]?.count).toBe(1);
  });

  it('activates an ONBOARDED student and schedules exactly one daily pair under concurrent ticks', async () => {
    const studentId = await createStudent('Ready to monitor','ONBOARDED');
    await Promise.all([runTick(db,{workerId:'test:monitor-1'}),runTick(db,{workerId:'test:monitor-2'})]);
    const [student] = await db<{status:string}[]>`SELECT status FROM students WHERE id=${studentId}`;
    expect(student?.status).toBe('ACTIVE');
    const jobs = await db<{job_type:string;count:number}[]>`SELECT job_type,count(*)::int AS count FROM scheduled_jobs WHERE student_id=${studentId} AND job_type IN ('STUDY_LOG_NUDGE','INACTIVITY_CHECK') GROUP BY job_type ORDER BY job_type`;
    expect(jobs).toEqual([{job_type:'INACTIVITY_CHECK',count:1},{job_type:'STUDY_LOG_NUDGE',count:1}]);
    const events = await db<{count:number}[]>`SELECT count(*)::int AS count FROM onboarding_events WHERE student_id=${studentId} AND event_type='MONITORING_STARTED'`;
    expect(events[0]?.count).toBe(1);
    const [scheduled] = await db<{run_at:Date;sequence_no:number}[]>`SELECT run_at,sequence_no FROM scheduled_jobs WHERE student_id=${studentId} AND job_type='STUDY_LOG_NUDGE'`;
    expect(DateTime.fromJSDate(scheduled!.run_at,{zone:'utc'}).setZone('Asia/Kolkata').toFormat('yyyy-LL-dd HH:mm')).toBe('2026-12-15 18:00');
  });

  it('accepts authenticated activity and deduplicates study logs by student and IST date', async () => {
    const studentId = await createStudent('Activity student');
    const denied = await app.inject({method:'POST',url:'/api/app/activity',payload:{student_id:studentId,kind:'APP_OPEN'}});
    expect(denied.statusCode).toBe(401);
    const first = await postActivity(studentId,'STUDY_LOG',{metadata:{minutes:30}});
    const replay = await postActivity(studentId,'STUDY_LOG',{metadata:{minutes:30}});
    expect(first.json()).toEqual({recorded:true});
    expect(replay.json()).toEqual({recorded:false});
    const [stored] = await db<{count:number;lastActivityAt:Date|null;logDate:Date}[]>`SELECT count(*)::int AS count,max(s.last_activity_at) AS "lastActivityAt",max(a.log_date) AS "logDate" FROM activity_logs a JOIN students s ON s.id=a.student_id WHERE a.student_id=${studentId} AND a.kind='STUDY_LOG'`;
    expect(stored?.count).toBe(1);
    expect(stored?.lastActivityAt).toBeInstanceOf(Date);
    expect(DateTime.fromJSDate(stored!.logDate,{zone:'utc'}).toFormat('yyyy-LL-dd')).toBe('2026-12-15');
    expect((await postActivity(crypto.randomUUID(),'APP_OPEN')).statusCode).toBe(404);
  });

  it('does not nudge when a study log arrived before 18:00', async () => {
    await setClock('2026-12-15T17:00:00');
    const studentId = await createStudent('Logged student');
    await scheduleStudyNudge(studentId);
    expect((await postActivity(studentId,'STUDY_LOG')).json()).toEqual({recorded:true});
    await setClock('2026-12-15T18:00:00');
    await runTick(db,{workerId:'test:logged-nudge'});
    const rows = await db<{count:number}[]>`SELECT count(*)::int AS count FROM notifications WHERE student_id=${studentId} AND template_key LIKE 'STUDY_LOG_NUDGE_%'`;
    expect(rows[0]?.count).toBe(0);
    expect((await db<{count:number}[]>`SELECT count(*)::int AS count FROM scheduled_jobs WHERE student_id=${studentId} AND job_type='STUDY_LOG_NUDGE' AND status='PENDING'`)[0]?.count).toBe(1);
  });

  it('nudges the student at 18:00 and the parent at 08:00 next day when no log arrives', async () => {
    await setClock('2026-12-15T17:00:00');
    const studentId = await createStudent('No log student');
    await scheduleStudyNudge(studentId);
    await setClock('2026-12-15T18:00:00');
    await runTick(db,{workerId:'test:missing-nudge'});
    const [studentNudge] = await db<{recipient_role:string;next_attempt_at:Date}[]>`SELECT recipient_role,next_attempt_at FROM notifications WHERE student_id=${studentId} AND template_key='STUDY_LOG_NUDGE_STUDENT'`;
    expect(studentNudge?.recipient_role).toBe('STUDENT');
    const [parentJob] = await db<{run_at:Date;sequence_no:number}[]>`SELECT run_at,sequence_no FROM scheduled_jobs WHERE student_id=${studentId} AND job_type='STUDY_LOG_NUDGE' AND payload->>'phase'='parent'`;
    expect(DateTime.fromJSDate(parentJob!.run_at,{zone:'utc'}).setZone('Asia/Kolkata').toFormat('yyyy-LL-dd HH:mm')).toBe('2026-12-16 08:00');
    await setClock('2026-12-16T08:00:00');
    await runTick(db,{workerId:'test:parent-nudge'});
    const parentNudge = await db<{recipient_role:string;channel:string}[]>`SELECT recipient_role,channel FROM notifications WHERE student_id=${studentId} AND template_key='STUDY_LOG_NUDGE_PARENT'`;
    expect(parentNudge.length).toBeGreaterThan(0);
    expect(parentNudge.every((n)=>n.recipient_role==='PARENT')).toBe(true);
  });

  it('skips the parent follow-up if a study log is submitted between nudges', async () => {
    await setClock('2026-12-15T17:00:00');
    const studentId = await createStudent('Logged after nudge');
    await scheduleStudyNudge(studentId);
    await setClock('2026-12-15T18:00:00');
    await runTick(db,{workerId:'test:student-nudge-only'});
    expect((await postActivity(studentId,'STUDY_LOG')).json()).toEqual({recorded:true});
    await setClock('2026-12-16T08:00:00');
    await runTick(db,{workerId:'test:skip-parent'});
    const [count] = await db<{count:number}[]>`SELECT count(*)::int AS count FROM notifications WHERE student_id=${studentId} AND template_key='STUDY_LOG_NUDGE_PARENT'`;
    expect(count?.count).toBe(0);
  });

  it('defers study nudges for a paused student', async () => {
    await setClock('2026-12-15T17:00:00');
    const studentId = await createStudent('Paused active student');
    await scheduleStudyNudge(studentId);
    await db`UPDATE students SET automation_paused=TRUE WHERE id=${studentId}`;
    await setClock('2026-12-15T18:00:00');
    await runTick(db,{workerId:'test:paused-nudge'});
    const [counts] = await db<{pendingJobs:number;nudges:number}[]>`SELECT (SELECT count(*)::int FROM scheduled_jobs WHERE student_id=${studentId} AND job_type='STUDY_LOG_NUDGE' AND status='PENDING') AS "pendingJobs",(SELECT count(*)::int FROM notifications WHERE student_id=${studentId} AND template_key LIKE 'STUDY_LOG_NUDGE_%') AS nudges`;
    expect(counts).toEqual({pendingJobs:1,nudges:0});
  });
});
