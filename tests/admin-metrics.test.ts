import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { buildApp } from '../src/server.js';
import { getDb } from '../src/db/client.js';
import { hashPassword } from '../src/admin/auth.js';
import { setClockTo, dbNow } from '../src/lib/clock.js';

const app = buildApp();
const db = getDb();
const email = 'metrics-admin@example.test';
const password = 'Task11-Metrics-Admin-Password';

async function loginCookie(): Promise<string> {
  const response = await app.inject({ method: 'POST', url: '/admin/login', payload: { email, password } });
  expect(response.statusCode).toBe(303);
  const cookies = response.headers['set-cookie'];
  const values = (Array.isArray(cookies) ? cookies : [cookies]).filter((value): value is string => typeof value === 'string');
  const session = values.find((value) => value.startsWith('alcovia_admin_session='))?.split(';')[0];
  const csrf = values.find((value) => value.startsWith('alcovia_admin_csrf='))?.split(';')[0];
  if (!session || !csrf) throw new Error('Admin login cookies were not issued');
  return `${session}; ${csrf}`;
}

beforeEach(async () => {
  await db`INSERT INTO admin_users(email,password_hash) VALUES (${email},${await hashPassword(password)})`;
  await setClockTo(db, DateTime.fromISO('2026-12-15T12:00:00', { zone: 'Asia/Kolkata' }).toJSDate());
  const now = await dbNow(db);
  const fixtures = [
    { name: 'Paid complete', trigger: 'PAYMENT', createdHoursAgo: 10, formHoursAgo: 9, loginHoursAgo: 8 },
    { name: 'Paid pending login', trigger: 'PAYMENT', createdHoursAgo: 28, formHoursAgo: 25, loginHoursAgo: null },
    { name: 'Trial converted', trigger: 'TRIAL', createdHoursAgo: 3, formHoursAgo: null, loginHoursAgo: 1 },
    { name: 'Trial pending', trigger: 'TRIAL', createdHoursAgo: 1, formHoursAgo: null, loginHoursAgo: null },
  ] as const;
  const ids: string[] = [];
  for (let index = 0; index < fixtures.length; index += 1) {
    const item = fixtures[index]!;
    const createdAt = new Date(now.getTime() - item.createdHoursAgo * 3_600_000);
    const formAt = item.formHoursAgo === null ? null : new Date(now.getTime() - item.formHoursAgo * 3_600_000);
    const loginAt = item.loginHoursAgo === null ? null : new Date(now.getTime() - item.loginHoursAgo * 3_600_000);
    const [parent] = await db<{ id: string }[]>`
      INSERT INTO parents(name,phone,email) VALUES (${`Metrics Parent ${index}`},${`+9198765100${index}0`},${`metrics-parent-${index}@example.test`}) RETURNING id
    `;
    const [student] = await db<{ id: string }[]>`
      INSERT INTO students(name,parent_id,cro_id,status,trigger_type,trigger_key,created_at,status_changed_at,form_submitted_at,first_login_at)
      VALUES (${item.name},${parent!.id},(SELECT id FROM cros WHERE active=TRUE LIMIT 1),
              ${item.loginHoursAgo === null ? 'PARENT_FORM_PENDING' : 'ACTIVE'},${item.trigger},${`${item.trigger.toLowerCase()}:metrics-${index}`},
              ${createdAt},${createdAt},${formAt},${loginAt}) RETURNING id
    `;
    ids.push(student!.id);
  }
  const [nowRow] = await db<{ now: Date }[]>`SELECT virtual_now() AS now`;
  await db`
    INSERT INTO scheduled_jobs(student_id,job_type,sequence_no,run_at,original_due_at,status,dedupe_key)
    VALUES (${ids[0]!},'PARENT_FORM_REMINDER',1,${nowRow!.now},${nowRow!.now},'DONE',${`PARENT_FORM_REMINDER:${ids[0]}:1`}),
           (${ids[0]!},'CRO_ESCALATION',1,${nowRow!.now},${nowRow!.now},'DONE',${`CRO_ESCALATION:${ids[0]}:1`})
  `;
  await db`
    INSERT INTO notifications(student_id,recipient_role,channel,recipient,template_key,body,status,attempts,next_attempt_at,dedupe_key)
    VALUES (${ids[0]!},'PARENT','WHATSAPP','+91987651000','PARENT_FORM_LINK','sent','DELIVERED',1,${nowRow!.now},${`${ids[0]}:PARENT_FORM_LINK:0:PARENT:WHATSAPP`}),
           (${ids[1]!},'PARENT','WHATSAPP','+91987651010','PARENT_FORM_LINK','failed','FAILED',1,${nowRow!.now},${`${ids[1]}:PARENT_FORM_LINK:0:PARENT:WHATSAPP`}),
           (${ids[2]!},'PARENT','SMS','+91987651020','PARENT_FORM_LINK','bounced','BOUNCED',1,${nowRow!.now},${`${ids[2]}:PARENT_FORM_LINK:0:PARENT:SMS`})
  `;
});

describe('Task 11 admin metrics', () => {
  it('protects the metrics page and reports defined conversion, delivery, reminder and escalation metrics', async () => {
    expect((await app.inject({ method: 'GET', url: '/admin/metrics' })).statusCode).toBe(302);
    const cookie = await loginCookie();
    const response = await app.inject({ method: 'GET', url: '/admin/metrics', headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('Payment → form completion');
    expect(response.body).toContain('Median 2h 0m · p90 2h 48m');
    expect(response.body).toContain('Form → first login');
    expect(response.body).toContain('50.0% (1/2)');
    expect(response.body).toContain('Reminders per completed form');
    expect(response.body).toContain('0.50');
    expect(response.body).toContain('WHATSAPP');
    expect(response.body).toContain('SMS');
    expect(response.body).toContain('50.0% (1/2)');
    expect(response.body).toContain('Students over stuck threshold');
    expect(response.body).toContain('CRO escalation rate');
    expect(response.body).toContain('25.0% (1/4)');
    expect(response.body).toContain('Paid first-login conversion');
    expect(response.body).toContain('Trial first-login conversion');
    expect(response.body).toContain('/admin/metrics');
    expect(response.body).toContain('first_login_at');
  });
});

afterAll(async () => { await app.close(); });
