import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { buildApp } from '../src/server.js';
import { closeDb, getDb, withTx } from '../src/db/client.js';
import { resetDb } from './helpers/db.js';
import { setClockTo, advanceClock } from '../src/lib/clock.js';
import { scheduleJob } from '../src/domain/jobs/schedule.js';
import { runTick } from '../src/worker/tick.js';
import { getEnv } from '../src/config/env.js';
import { hashPassword } from '../src/admin/auth.js';

const app = buildApp();
const db = getDb();
const appHeaders = {'x-app-key':getEnv().APP_API_KEY};
const adminEmail = 'task10b-admin@example.test';
const adminPassword = 'Task-10B-Password-24';

async function createActiveStudent(name: string): Promise<string> {
  const [cro] = await db<{id:string}[]>`SELECT id FROM cros WHERE active=TRUE ORDER BY id LIMIT 1`;
  const [parent] = await db<{id:string}[]>`INSERT INTO parents(name,phone,email) VALUES (${`${name} Parent`},'+919922223333',${`${crypto.randomUUID()}@example.test`}) RETURNING id`;
  const [student] = await db<{id:string}[]>`
    INSERT INTO students(name,phone,parent_id,cro_id,trigger_type,trigger_key,status)
    VALUES (${name},'+919922223334',${parent!.id},${cro!.id},'TRIAL',${`trial:task10b-${crypto.randomUUID()}`},'ACTIVE') RETURNING id
  `;
  return student!.id;
}
async function scheduleCheck(studentId:string, sequence:number, at?:Date, payload:Record<string,unknown> = {}) {
  const due = at ?? (await db<{now:Date}[]>`SELECT virtual_now() AS now`)[0]!.now;
  return withTx((tx)=>scheduleJob(tx,{studentId,jobType:'INACTIVITY_CHECK',seq:sequence,due,payload}));
}
async function makeDue(studentId:string, sequence:number) {
  await db`UPDATE scheduled_jobs SET run_at=virtual_now(),original_due_at=virtual_now() WHERE student_id=${studentId} AND job_type='INACTIVITY_CHECK' AND sequence_no=${sequence} AND status='PENDING'`;
}
async function setClock(at:string) { await setClockTo(db,DateTime.fromISO(at,{zone:'Asia/Kolkata'}).toJSDate()); }
async function postActivity(studentId:string,kind:string,extra:Record<string,unknown> = {}) {
  return app.inject({method:'POST',url:'/api/app/activity',headers:appHeaders,payload:{student_id:studentId,kind,...extra}});
}
async function login():Promise<{cookie:string}> {
  await db`INSERT INTO admin_users(email,password_hash) VALUES (${adminEmail},${await hashPassword(adminPassword)})`;
  const response = await app.inject({method:'POST',url:'/admin/login',payload:{email:adminEmail,password:adminPassword}});
  const values = (Array.isArray(response.headers['set-cookie']) ? response.headers['set-cookie'] : [response.headers['set-cookie']]).filter((v):v is string=>typeof v==='string');
  const session=values.find((v)=>v.startsWith('alcovia_admin_session='))?.split(';')[0];
  const csrf=values.find((v)=>v.startsWith('alcovia_admin_csrf='))?.split(';')[0];
  if(!session||!csrf) throw new Error('Admin cookies not found');
  return {cookie:`${session}; ${csrf}`};
}
async function addParentNotification(studentId:string,status:string,ageMinutes:number) {
  await db`INSERT INTO notifications(student_id,recipient_role,channel,recipient,template_key,body,status,max_attempts,next_attempt_at,dedupe_key,created_at)
    SELECT ${studentId},'PARENT','WHATSAPP',p.phone,'APP_LINK','old parent message',${status},3,virtual_now(),${`task10b-parent-${crypto.randomUUID()}`},virtual_now()-make_interval(mins=>${ageMinutes})
    FROM students s JOIN parents p ON p.id=s.parent_id WHERE s.id=${studentId}`;
}

beforeEach(async()=>{await resetDb();await setClock('2026-12-15T10:00:00');});
afterAll(async()=>{await app.close();await closeDb();});

describe('Task 10 Phase B missed sessions and inactivity',()=>{
  it('sends missed class and mentor messages to student, parent and CRO and deduplicates event replays',async()=>{
    const studentId=await createActiveStudent('Missed session student');
    const payload={student_id:studentId,kind:'CLASS_MISSED',event_id:'lesson-evt-1',log_date:'2026-12-15',metadata:{session_name:'Physics review'}};
    const first=await app.inject({method:'POST',url:'/api/app/activity',headers:appHeaders,payload});
    expect(first.statusCode).toBe(200);expect(first.json()).toEqual({recorded:true});
    const before=await db<{recipient_role:string;template_key:string;body:string}[]>`SELECT recipient_role,template_key,body FROM notifications WHERE student_id=${studentId} AND template_key LIKE 'SESSION_MISSED_%' ORDER BY recipient_role,channel`;
    expect(new Set(before.map((n)=>n.recipient_role))).toEqual(new Set(['STUDENT','PARENT','CRO']));
    expect(before.filter((n)=>n.recipient_role==='STUDENT')).toHaveLength(1);
    expect(before.filter((n)=>n.recipient_role==='PARENT').length).toBeGreaterThan(0);
    expect(before.filter((n)=>n.recipient_role==='CRO').length).toBeGreaterThan(0);
    expect(before.every((n)=>n.body.includes('Physics review'))).toBe(true);
    expect((await app.inject({method:'POST',url:'/api/app/activity',headers:appHeaders,payload})).json()).toEqual({recorded:false});
    expect((await db<{count:number}[]>`SELECT count(*)::int AS count FROM notifications WHERE student_id=${studentId} AND template_key LIKE 'SESSION_MISSED_%'`)[0]?.count).toBe(before.length);
    const mentorPayload={student_id:studentId,kind:'MENTOR_SESSION_MISSED',event_id:'mentor-evt-1',log_date:'2026-12-15',metadata:{session_name:'Mentor check-in'}};
    expect((await app.inject({method:'POST',url:'/api/app/activity',headers:appHeaders,payload:mentorPayload})).json()).toEqual({recorded:true});
    const mentorMessages=await db<{recipient_role:string;body:string}[]>`SELECT recipient_role,body FROM notifications WHERE student_id=${studentId} AND template_key LIKE 'SESSION_MISSED_%' AND body LIKE '%Mentor check-in%'`;
    expect(new Set(mentorMessages.map((n)=>n.recipient_role))).toEqual(new Set(['STUDENT','PARENT','CRO']));
    expect((await app.inject({method:'POST',url:'/api/app/activity',headers:appHeaders,payload:mentorPayload})).json()).toEqual({recorded:false});
    expect((await db<{count:number}[]>`SELECT count(*)::int AS count FROM notifications WHERE student_id=${studentId} AND template_key LIKE 'SESSION_MISSED_%'`)[0]?.count).toBe(before.length+mentorMessages.length);
    expect((await app.inject({method:'POST',url:'/api/app/activity',headers:appHeaders,payload:{student_id:studentId,kind:'MENTOR_SESSION_MISSED',metadata:{}}})).statusCode).toBe(400);
  });

  it('escalates after three inactive days with accurate engagement and parent-notification context',async()=>{
    const studentId=await createActiveStudent('Inactive context student');
    await db`UPDATE students SET status_changed_at=virtual_now()-interval '3 days' WHERE id=${studentId}`;
    await db`UPDATE automation_configs SET value='["EMAIL"]'::jsonb WHERE key='channel_order'`;
    for (const date of ['2026-12-10','2026-12-12']) await db`INSERT INTO activity_logs(student_id,kind,log_date) VALUES (${studentId},'STUDY_LOG',${date}::date)`;
    for (const session of [{id:'session-a',date:'2026-12-11'},{id:'session-b',date:'2026-12-13'}]) await db`INSERT INTO activity_logs(student_id,kind,event_id,log_date) VALUES (${studentId},'CLASS_MISSED',${session.id},${session.date}::date)`;
    await addParentNotification(studentId,'DELIVERED',40);
    await addParentNotification(studentId,'FAILED',20);
    await addParentNotification(studentId,'PENDING',5);
    await scheduleCheck(studentId,1);
    await runTick(db,{workerId:'test:inactive-context'});
    const rows=await db<{body:string;recipient_role:string;channel:string}[]>`SELECT body,recipient_role,channel FROM notifications WHERE student_id=${studentId} AND template_key='INACTIVITY_ESCALATION'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.recipient_role).toBe('CRO');
    expect(rows[0]?.body).toContain('inactive for 3 days');
    expect(rows[0]?.body).toContain('No logged activity');
    expect(rows[0]?.body).toContain('Missed study logs (7 days): 5');
    expect(rows[0]?.body).toContain('Missed sessions (7 days): 2');
    expect(rows[0]?.body).toContain('APP_LINK WHATSAPP: PENDING');
    expect(rows[0]?.body).toContain('APP_LINK WHATSAPP: FAILED');
    const [student]=await db<{needs_attention:boolean;attention_reason:string}[]>`SELECT needs_attention,attention_reason FROM students WHERE id=${studentId}`;
    expect(student).toEqual({needs_attention:true,attention_reason:'STUCK'});
    expect((await db<{count:number}[]>`SELECT count(*)::int AS count FROM scheduled_jobs WHERE student_id=${studentId} AND job_type='INACTIVITY_CHECK' AND status='PENDING' AND sequence_no=2`)[0]?.count).toBe(1);
    await db`UPDATE notifications SET status='PENDING',next_attempt_at=virtual_now()+interval '1 hour' WHERE student_id=${studentId} AND template_key='INACTIVITY_ESCALATION'`;
    await advanceClock(db,24*60);
    await makeDue(studentId,2);
    await runTick(db,{workerId:'test:pending-cro-notice'});
    expect((await db<{count:number}[]>`SELECT count(*)::int AS count FROM notifications WHERE student_id=${studentId} AND template_key='INACTIVITY_ESCALATION'`)[0]?.count).toBe(1);
  });

  it('resets the escalation allowance after activity and honours the configured repeat limit',async()=>{
    const studentId=await createActiveStudent('Reset escalation student');
    await db`UPDATE students SET status_changed_at=virtual_now()-interval '5 days' WHERE id=${studentId}`;
    await db`UPDATE automation_configs SET value='["EMAIL"]'::jsonb WHERE key='channel_order'`;
    await db`UPDATE automation_configs SET value='{"notify_cro":true,"repeat_every_hours":24,"max_escalations":2}'::jsonb WHERE key='escalation'`;
    await scheduleCheck(studentId,1);
    await runTick(db,{workerId:'test:inactive-first'});
    expect((await db<{count:number}[]>`SELECT count(*)::int AS count FROM notifications WHERE student_id=${studentId} AND template_key='INACTIVITY_ESCALATION'`)[0]?.count).toBe(1);
    expect((await postActivity(studentId,'APP_OPEN')).json()).toEqual({recorded:true});
    expect((await db<{needs_attention:boolean}[]>`SELECT needs_attention FROM students WHERE id=${studentId}`)[0]?.needs_attention).toBe(false);
    await advanceClock(db,24*60);
    await makeDue(studentId,2);
    await runTick(db,{workerId:'test:activity-reset'});
    const [resetJob]=await db<{payload:{escalation_count:number;last_escalated_at:string|null}}[]>`SELECT payload FROM scheduled_jobs WHERE student_id=${studentId} AND job_type='INACTIVITY_CHECK' AND sequence_no=3`;
    expect(resetJob?.payload).toEqual({escalation_count:0,last_escalated_at:null});
    expect((await db<{count:number}[]>`SELECT count(*)::int AS count FROM notifications WHERE student_id=${studentId} AND template_key='INACTIVITY_ESCALATION'`)[0]?.count).toBe(1);

    await db`UPDATE students SET last_activity_at=virtual_now()-interval '5 days' WHERE id=${studentId}`;
    await advanceClock(db,24*60);
    await makeDue(studentId,3);
    await runTick(db,{workerId:'test:inactive-again'});
    expect((await db<{count:number}[]>`SELECT count(*)::int AS count FROM notifications WHERE student_id=${studentId} AND template_key='INACTIVITY_ESCALATION'`)[0]?.count).toBe(2);
    await advanceClock(db,24*60);
    await makeDue(studentId,4);
    await runTick(db,{workerId:'test:repeat-limit'});
    expect((await db<{count:number}[]>`SELECT count(*)::int AS count FROM notifications WHERE student_id=${studentId} AND template_key='INACTIVITY_ESCALATION'`)[0]?.count).toBe(3);
  });

  it('pushes CRO escalation to quiet hours and defers its job while automation is paused',async()=>{
    const studentId=await createActiveStudent('Quiet inactivity student');
    await db`UPDATE students SET status_changed_at=virtual_now()-interval '4 days' WHERE id=${studentId}`;
    await db`UPDATE automation_configs SET value='["EMAIL"]'::jsonb WHERE key='channel_order'`;
    await setClock('2026-12-15T21:00:00');
    await scheduleCheck(studentId,1);
    await makeDue(studentId,1);
    await runTick(db,{workerId:'test:quiet-escalation'});
    const [notice]=await db<{next_attempt_at:Date}[]>`SELECT next_attempt_at FROM notifications WHERE student_id=${studentId} AND template_key='INACTIVITY_ESCALATION'`;
    expect(DateTime.fromJSDate(notice!.next_attempt_at,{zone:'utc'}).setZone('Asia/Kolkata').toFormat('yyyy-LL-dd HH:mm')).toBe('2026-12-16 08:00');

    const pausedId=await createActiveStudent('Paused inactivity student');
    await db`UPDATE students SET automation_paused=TRUE,status_changed_at=virtual_now()-interval '4 days' WHERE id=${pausedId}`;
    await scheduleCheck(pausedId,1);
    await runTick(db,{workerId:'test:paused-inactivity'});
    expect((await db<{count:number}[]>`SELECT count(*)::int AS count FROM notifications WHERE student_id=${pausedId} AND template_key='INACTIVITY_ESCALATION'`)[0]?.count).toBe(0);
    expect((await db<{status:string}[]>`SELECT status FROM scheduled_jobs WHERE student_id=${pausedId} AND job_type='INACTIVITY_CHECK'`)[0]?.status).toBe('PENDING');
  });

  it('shows activity, inactivity counts and parent delivery history on the admin student page',async()=>{
    const studentId=await createActiveStudent('Admin engagement student');
    await postActivity(studentId,'APP_OPEN',{metadata:{device:'test'}});
    await addParentNotification(studentId,'DELIVERED',30);
    const auth=await login();
    const response=await app.inject({method:'GET',url:`/admin/students/${studentId}`,headers:{cookie:auth.cookie}});
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('Engagement and inactivity context');
    expect(response.body).toContain('APP_OPEN');
    expect(response.body).toContain('Last 3 parent notifications');
    expect(response.body).toContain('DELIVERED');
  });
});
