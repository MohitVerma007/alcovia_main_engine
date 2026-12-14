import { describe, expect, it } from 'vitest';
import { getDb, withTx } from '../src/db/client.js';
import { DuplicateTrigger, NoActiveCro, startOnboardingTx, UnknownCro } from '../src/domain/onboarding.js';
import { applyTransition } from '../src/domain/state.js';
import { contactsSchema, normalizePhone } from '../src/lib/validate.js';

const contactInput = {
  student_name: 'Aarav Student',
  student_phone: '9876543210',
  parent_name: 'Parent Example',
  parent_phone: '9876501234',
  parent_email: 'PARENT@EXAMPLE.TEST',
};
const contacts = contactsSchema.parse(contactInput);

async function createStudent(): Promise<string> {
  const db = getDb();
  const [parent] = await db<{ id: string }[]>`
    INSERT INTO parents (name, phone, email)
    VALUES ('Test Parent', '+919876500001', 'test-parent@example.test') RETURNING id
  `;
  if (!parent) throw new Error('Test parent insert failed');
  const [student] = await db<{ id: string }[]>`
    INSERT INTO students (name, parent_id, cro_id, trigger_type, trigger_key)
    SELECT 'Test Student', ${parent.id}, id, 'TRIAL', ${`test:${crypto.randomUUID()}`} FROM cros LIMIT 1
    RETURNING id
  `;
  if (!student) throw new Error('Test student insert failed');
  return student.id;
}

async function addJob(studentId: string, jobType: string, key: string): Promise<void> {
  await getDb()`
    INSERT INTO scheduled_jobs (student_id, job_type, run_at, original_due_at, dedupe_key)
    VALUES (${studentId}, ${jobType}, virtual_now(), virtual_now(), ${key})
  `;
}

describe('state transitions', () => {
  it('allows exactly one of eight concurrent copies of the same transition', async () => {
    const db = getDb();
    const studentId = await createStudent();
    const results = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      withTx((tx) => applyTransition(tx, studentId, 'FORM_SUBMITTED', `test:${index}`, { source: 'concurrency-test' })),
    ));
    expect(results.filter((result) => result.applied)).toHaveLength(1);
    const events = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM onboarding_events WHERE student_id = ${studentId} AND event_type = 'FORM_SUBMITTED'
    `;
    expect(events[0]?.count).toBe(1);
  });

  it('rejects backward and repeated transitions without creating events', async () => {
    const db = getDb();
    const studentId = await createStudent();
    const illegal = await withTx((tx) => applyTransition(tx, studentId, 'QUESTIONS_COMPLETED', 'test'));
    expect(illegal).toEqual({ applied: false });
    const first = await withTx((tx) => applyTransition(tx, studentId, 'FORM_SUBMITTED', 'test'));
    const repeated = await withTx((tx) => applyTransition(tx, studentId, 'FORM_SUBMITTED', 'test'));
    expect(first).toEqual({ applied: true, from: 'PARENT_FORM_PENDING', to: 'APP_INSTALL_PENDING' });
    expect(repeated).toEqual({ applied: false });
    const events = await db<{ count: number }[]>`SELECT count(*)::int AS count FROM onboarding_events WHERE student_id = ${studentId}`;
    expect(events[0]?.count).toBe(1);
  });

  it('allows FIRST_LOGIN from APP_INSTALL_PENDING', async () => {
    const studentId = await createStudent();
    await getDb()`UPDATE students SET status = 'APP_INSTALL_PENDING' WHERE id = ${studentId}`;
    const result = await withTx((tx) => applyTransition(tx, studentId, 'FIRST_LOGIN', 'test'));
    expect(result).toEqual({ applied: true, from: 'APP_INSTALL_PENDING', to: 'QUESTIONS_IN_PROGRESS' });
  });

  it('clears only the recoverable attention reasons and keeps attention columns consistent', async () => {
    const db = getDb();
    const remindersStudent = await createStudent();
    await db`UPDATE students SET needs_attention = TRUE, attention_reason = 'REMINDERS_EXHAUSTED', attention_since = virtual_now() WHERE id = ${remindersStudent}`;
    await withTx((tx) => applyTransition(tx, remindersStudent, 'FORM_SUBMITTED', 'test'));

    const stuckStudent = await createStudent();
    await db`UPDATE students SET needs_attention = TRUE, attention_reason = 'STUCK', attention_since = virtual_now() WHERE id = ${stuckStudent}`;
    await withTx((tx) => applyTransition(tx, stuckStudent, 'FORM_SUBMITTED', 'test'));

    const deliveryStudent = await createStudent();
    await db`UPDATE students SET needs_attention = TRUE, attention_reason = 'DELIVERY_FAILED', attention_since = virtual_now() WHERE id = ${deliveryStudent}`;
    await withTx((tx) => applyTransition(tx, deliveryStudent, 'FORM_SUBMITTED', 'test'));

    const rows = await db<{ id: string; needs_attention: boolean; attention_reason: string | null; attention_since: Date | null }[]>`
      SELECT id, needs_attention, attention_reason, attention_since FROM students
      WHERE id = ANY(${db.array([remindersStudent, stuckStudent, deliveryStudent])}::uuid[])
    `;
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const id of [remindersStudent, stuckStudent]) {
      expect(byId.get(id)).toMatchObject({ needs_attention: false, attention_reason: null, attention_since: null });
    }
    expect(byId.get(deliveryStudent)).toMatchObject({ needs_attention: true, attention_reason: 'DELIVERY_FAILED' });
    expect(byId.get(deliveryStudent)?.attention_since).toBeInstanceOf(Date);
  });

  it('cancels only the transition-specific pending and processing jobs', async () => {
    const db = getDb();
    const formStudent = await createStudent();
    await addJob(formStudent, 'PARENT_FORM_REMINDER', 'test:form:parent');
    await addJob(formStudent, 'CRO_ESCALATION', 'test:form:cro');
    await addJob(formStudent, 'APP_INSTALL_REMINDER', 'test:form:app');
    await withTx((tx) => applyTransition(tx, formStudent, 'FORM_SUBMITTED', 'test'));
    const formJobs = await db<{ job_type: string; status: string }[]>`SELECT job_type, status FROM scheduled_jobs WHERE student_id = ${formStudent}`;
    expect(formJobs.find((job) => job.job_type === 'PARENT_FORM_REMINDER')?.status).toBe('CANCELLED');
    expect(formJobs.find((job) => job.job_type === 'CRO_ESCALATION')?.status).toBe('CANCELLED');
    expect(formJobs.find((job) => job.job_type === 'APP_INSTALL_REMINDER')?.status).toBe('PENDING');

    const loginStudent = await createStudent();
    await getDb()`UPDATE students SET status = 'APP_INSTALL_PENDING' WHERE id = ${loginStudent}`;
    await addJob(loginStudent, 'APP_INSTALL_REMINDER', 'test:login:app');
    await addJob(loginStudent, 'CRO_ESCALATION', 'test:login:cro');
    await addJob(loginStudent, 'PARENT_FORM_REMINDER', 'test:login:parent');
    await withTx((tx) => applyTransition(tx, loginStudent, 'FIRST_LOGIN', 'test'));
    const loginJobs = await db<{ job_type: string; status: string }[]>`SELECT job_type, status FROM scheduled_jobs WHERE student_id = ${loginStudent}`;
    expect(loginJobs.find((job) => job.job_type === 'APP_INSTALL_REMINDER')?.status).toBe('CANCELLED');
    expect(loginJobs.find((job) => job.job_type === 'CRO_ESCALATION')?.status).toBe('CANCELLED');
    expect(loginJobs.find((job) => job.job_type === 'PARENT_FORM_REMINDER')?.status).toBe('PENDING');
  });
});

describe('onboarding entry service', () => {
  it('rolls back the parent insert when the trigger key already exists', async () => {
    const db = getDb();
    const input = { trigger: { type: 'TRIAL' as const, key: 'trial:dedupe-test' }, contacts, actor: 'test:admin', metadata: { plan: 'trial' } };
    const created = await withTx((tx) => startOnboardingTx(tx, input));
    const before = await db<{ count: number }[]>`SELECT count(*)::int AS count FROM parents`;
    await expect(withTx((tx) => startOnboardingTx(tx, input))).rejects.toBeInstanceOf(DuplicateTrigger);
    const after = await db<{ count: number }[]>`SELECT count(*)::int AS count FROM parents`;
    const students = await db<{ count: number }[]>`SELECT count(*)::int AS count FROM students WHERE trigger_key = 'trial:dedupe-test'`;
    const events = await db<{ event_type: string; from_status: string | null; to_status: string }[]>`
      SELECT event_type, from_status, to_status FROM onboarding_events WHERE student_id = ${created.studentId}
    `;
    expect(after[0]?.count).toBe(before[0]?.count);
    expect(students[0]?.count).toBe(1);
    expect(events).toEqual([{ event_type: 'TRIAL_GRANTED', from_status: null, to_status: 'PARENT_FORM_PENDING' }]);
  });

  it('requires an active CRO and validates an explicitly selected CRO', async () => {
    const db = getDb();
    const input = { trigger: { type: 'PAYMENT' as const, key: 'payment:no-cro' }, contacts, actor: 'test:system' };
    await db`UPDATE cros SET active = FALSE`;
    await expect(withTx((tx) => startOnboardingTx(tx, input))).rejects.toBeInstanceOf(NoActiveCro);
    await db`INSERT INTO cros (name, email, active) VALUES ('Inactive only', 'inactive@example.test', FALSE)`;
    const [inactive] = await db<{ id: string }[]>`SELECT id FROM cros WHERE email = 'inactive@example.test'`;
    await expect(withTx((tx) => startOnboardingTx(tx, { ...input, croId: inactive!.id }))).rejects.toBeInstanceOf(UnknownCro);
  });

  it('normalizes contact numbers and email addresses', () => {
    expect(normalizePhone('987 654 3210')).toBe('+919876543210');
    expect(contacts.parent_phone).toBe('+919876501234');
    expect(contacts.parent_email).toBe('parent@example.test');
    expect(() => normalizePhone('123')).toThrow('valid E.164');
  });
});
