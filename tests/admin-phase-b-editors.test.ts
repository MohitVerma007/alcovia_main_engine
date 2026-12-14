import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { buildApp } from '../src/server.js';
import { closeDb, getDb, withTx } from '../src/db/client.js';
import { hashPassword } from '../src/admin/auth.js';
import { resetDb } from './helpers/db.js';
import { setClockTo } from '../src/lib/clock.js';
import { loadConfig } from '../src/domain/config.js';
import { startOnboardingTx } from '../src/domain/onboarding.js';

const app = buildApp();
const db = getDb();
const email = 'task09-editors@example.test';
const password = 'Task-09-Editors-Password-25';

async function login(): Promise<{ cookie: string; csrf: string }> {
  const response = await app.inject({ method: 'POST', url: '/admin/login', payload: { email, password } });
  expect(response.statusCode).toBe(303);
  const values = (Array.isArray(response.headers['set-cookie']) ? response.headers['set-cookie'] : [response.headers['set-cookie']]).filter((v): v is string => typeof v === 'string');
  const session = values.find((v) => v.startsWith('alcovia_admin_session='))?.split(';')[0];
  const csrfCookie = values.find((v) => v.startsWith('alcovia_admin_csrf='))?.split(';')[0];
  const csrf = csrfCookie?.slice('alcovia_admin_csrf='.length);
  if (!session || !csrfCookie || !csrf) throw new Error('Admin cookies missing');
  return { cookie: `${session}; ${csrfCookie}`, csrf };
}
function form(url: string, auth: { cookie: string; csrf: string }, values: Record<string,string>) {
  const payload = new URLSearchParams({ ...values, _csrf: auth.csrf }).toString();
  return app.inject({ method: 'POST', url, headers: { cookie: auth.cookie, 'content-type': 'application/x-www-form-urlencoded' }, payload });
}
async function trial(key: string) {
  return withTx((tx) => startOnboardingTx(tx, {
    trigger: { type: 'TRIAL', key: `trial:${key}` },
    contacts: { student_name: 'Editor Test Student', student_phone: '+919900001111', parent_name: 'Editor Parent', parent_phone: '+919900001112', parent_email: `${key}@example.test` },
    actor: 'test:admin-editors',
  }));
}

beforeEach(async () => {
  await resetDb();
  await db`INSERT INTO admin_users(email,password_hash) VALUES (${email},${await hashPassword(password)})`;
  await setClockTo(db, DateTime.fromISO('2026-12-15T10:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
});
afterAll(async () => { await app.close(); await closeDb(); });

describe('Task 09 admin Phase B editors', () => {
  it('rejects invalid config without changing stored values, then audits a valid change', async () => {
    const auth = await login();
    const before = await loadConfig(db);
    const bad = await form('/admin/config', auth, {
      reminder_interval_minutes: '-1', max_reminders: '6', quiet_timezone:'Asia/Kolkata',quiet_from:'08:00',quiet_until:'20:00',
      token_ttl_hours:'72',channel_order:'WHATSAPP,SMS,EMAIL',retry:JSON.stringify({max_attempts:3,backoff_minutes:[1,5,30]}),
      escalation:JSON.stringify({notify_cro:true,repeat_every_hours:24,max_escalations:3}),stuck_threshold_hours:JSON.stringify(before.stuckThresholdHours),
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).toContain('greater than 0');
    expect((await loadConfig(db)).reminderIntervalMinutes).toBe(before.reminderIntervalMinutes);
    const good = await form('/admin/config', auth, {
      reminder_interval_minutes:'180',max_reminders:'6',quiet_timezone:'Asia/Kolkata',quiet_from:'08:00',quiet_until:'20:00',
      token_ttl_hours:'72',channel_order:'WHATSAPP,SMS,EMAIL',retry:JSON.stringify({max_attempts:3,backoff_minutes:[1,5,30]}),
      escalation:JSON.stringify({notify_cro:true,repeat_every_hours:24,max_escalations:3}),stuck_threshold_hours:JSON.stringify(before.stuckThresholdHours),
    });
    expect(good.statusCode).toBe(303);
    expect((await loadConfig(db)).reminderIntervalMinutes).toBe(180);
    const [audit] = await db<{before:unknown;after:unknown;admin_id:string}[]>`SELECT before,after,admin_id FROM admin_audit WHERE action='config.update'`;
    expect(audit?.before).toMatchObject({reminderIntervalMinutes:240});
    expect(audit?.after).toMatchObject({reminderIntervalMinutes:180});
    expect(audit?.admin_id).toBe((await db<{id:string}[]>`SELECT id FROM admin_users WHERE email=${email}`)[0]?.id);
  });

  it('uses changed reminder cadence on the next reminder and pushes 18:00 to 09:00 with a 09–17 window', async () => {
    const auth = await login();
    const student = await trial(crypto.randomUUID());
    const config = await loadConfig(db);
    await form('/admin/config', auth, {
      reminder_interval_minutes:'60',max_reminders:String(config.maxReminders),
      quiet_timezone:'Asia/Kolkata',quiet_from:'09:00',quiet_until:'17:00',token_ttl_hours:String(config.tokenTtlHours),
      channel_order:config.channelOrder.join(','),retry:JSON.stringify({max_attempts:config.retry.maxAttempts,backoff_minutes:config.retry.backoffMinutes}),
      escalation:JSON.stringify({notify_cro:config.escalation.notifyCro,repeat_every_hours:config.escalation.repeatEveryHours,max_escalations:config.escalation.maxEscalations}),
      stuck_threshold_hours:JSON.stringify(config.stuckThresholdHours),
    });
    // Run the first reminder at 18:00. Its next run is computed from processing time + the new 60 minute config,
    // then quiet hours move it to the next morning at 09:00 IST.
    await setClockTo(db, DateTime.fromISO('2026-12-15T18:00:00', {zone:'Asia/Kolkata'}).toJSDate());
    const [job] = await db<{id:string}[]>`SELECT id FROM scheduled_jobs WHERE student_id=${student.studentId} AND job_type='PARENT_FORM_REMINDER' AND status='PENDING' ORDER BY sequence_no LIMIT 1`;
    expect(job).toBeTruthy();
    await db`UPDATE scheduled_jobs SET run_at=virtual_now(),original_due_at=virtual_now() WHERE id=${job!.id}`;
    const { runTick } = await import('../src/worker/tick.js');
    await runTick(db, { workerId: 'test:editor-reminder' });
    const [next] = await db<{run_at:Date;sequence_no:number}[]>`SELECT run_at,sequence_no FROM scheduled_jobs WHERE student_id=${student.studentId} AND job_type='PARENT_FORM_REMINDER' AND status='PENDING' AND sequence_no=2`;
    expect(next?.sequence_no).toBe(2);
    expect(DateTime.fromJSDate(next!.run_at,{zone:'utc'}).setZone('Asia/Kolkata').toFormat('HH:mm')).toBe('09:00');
    expect(DateTime.fromJSDate(next!.run_at,{zone:'utc'}).setZone('Asia/Kolkata').toFormat('yyyy-LL-dd')).toBe('2026-12-16');
  });

  it('rejects unknown template variables and uses an edited template on the next render', async () => {
    const auth = await login();
    const [current] = await db<{subject:string|null;body:string}[]>`SELECT subject,body FROM message_templates WHERE key='PARENT_FORM_LINK' AND channel='WHATSAPP'`;
    const unknown = await form('/admin/templates', auth, {key:'PARENT_FORM_LINK',channel:'WHATSAPP',subject:current!.subject ?? '',body:'Hi {{unknown_variable}} {{link}}',action:'save'});
    expect(unknown.statusCode).toBe(400);
    expect(unknown.body).toContain('Unknown template variable');
    const updated = await form('/admin/templates', auth, {key:'PARENT_FORM_LINK',channel:'WHATSAPP',subject:current!.subject ?? '',body:'Edited hello {{parent_name}}: {{link}}',action:'save'});
    expect(updated.statusCode).toBe(303);
    const student = await trial(crypto.randomUUID());
    const [message] = await db<{body:string}[]>`SELECT body FROM notifications WHERE student_id=${student.studentId} AND template_key='PARENT_FORM_LINK' AND channel='WHATSAPP'`;
    expect(message?.body).toContain('Edited hello Editor Parent:');
    const [audit] = await db<{before:unknown;after:unknown}[]>`SELECT before,after FROM admin_audit WHERE action='template.update'`;
    expect(audit?.before).toMatchObject({body:current!.body});
    expect(audit?.after).toMatchObject({body:'Edited hello {{parent_name}}: {{link}}'});
    const missingLink = await form('/admin/templates', auth, {key:'PARENT_FORM_LINK',channel:'WHATSAPP',subject:'x',body:'No link',action:'save'});
    expect(missingLink.statusCode).toBe(400);
    expect(missingLink.body).toContain('{{link}}');
  });

  it('rejects question cycles and applies a valid branch edit to the next student answer', async () => {
    const auth = await login();
    const page = await app.inject({method:'GET',url:'/admin/questions',headers:{cookie:auth.cookie}});
    const match = page.body.match(/<textarea name="questions"[^>]*>([\s\S]*?)<\/textarea>/);
    if (!match) throw new Error('Question tree editor JSON missing');
    const questions = JSON.parse(match[1]!.replaceAll('&quot;','"').replaceAll('&amp;','&').replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&#39;',"'")) as Array<Record<string,unknown>>;
    const start = questions.find((q) => q.key === 'preparing_for_exam')!;
    start.next_rules = [{ default: 'preparing_for_exam' }];
    const cycle = await form('/admin/questions', auth, {questions:JSON.stringify(questions),sample_answers:'{}',action:'save'});
    expect(cycle.statusCode, cycle.body.match(/<div role="alert">([\s\S]*?)<\/div>/)?.[1]).toBe(422);
    expect(cycle.body).toContain('Cycle detected');
    const unchanged = await db<{version:number}[]>`SELECT version FROM questions WHERE key='preparing_for_exam'`;
    expect(unchanged[0]?.version).toBe(1);

    const again = await app.inject({method:'GET',url:'/admin/questions',headers:{cookie:auth.cookie}});
    const json = again.body.match(/<textarea name="questions"[^>]*>([\s\S]*?)<\/textarea>/)![1]!;
    const tree = JSON.parse(json.replaceAll('&quot;','"').replaceAll('&amp;','&').replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&#39;',"'")) as Array<Record<string,unknown>>;
    const exam = tree.find((q) => q.key === 'preparing_for_exam')!;
    exam.next_rules = [{when:{fact:'exam_prep',op:'eq',value:true},next:'exam_name'},{when:{fact:'exam_prep',op:'eq',value:false},next:'goals'}];
    expect((await form('/admin/questions',auth,{questions:JSON.stringify(tree),sample_answers:'{}',action:'save'})).statusCode).toBe(303);
    const student = await trial(crypto.randomUUID());
    await db`UPDATE students SET status='QUESTIONS_IN_PROGRESS' WHERE id=${student.studentId}`;
    const answer = await app.inject({method:'POST',url:'/api/app/questions/answer',headers:{'x-app-key':process.env.APP_API_KEY},payload:{student_id:student.studentId,question_key:'preparing_for_exam',answer:'no'}});
    expect(answer.statusCode).toBe(200);
    expect(answer.json().question.key).toBe('goals');
    const [row] = await db<{version:number}[]>`SELECT version FROM questions WHERE key='preparing_for_exam'`;
    expect(row?.version).toBe(2);
    const [audit] = await db<{before:unknown;after:unknown}[]>`SELECT before,after FROM admin_audit WHERE action='questions.update'`;
    expect(audit?.before).toBeTruthy();
    expect(audit?.after).toBeTruthy();
  });
});
