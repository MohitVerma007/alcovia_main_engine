import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server.js';
import { getDb } from '../src/db/client.js';
import { getEnv } from '../src/config/env.js';

const app = buildApp();
const db = getDb();
const appHeaders = { 'x-app-key': getEnv().APP_API_KEY };
const adminHeaders = { authorization: `Bearer ${getEnv().ADMIN_API_KEY}` };

async function createQuestionStudent(status = 'QUESTIONS_IN_PROGRESS'): Promise<string> {
  const [cro] = await db<{ id: string }[]>`SELECT id FROM cros WHERE active = TRUE ORDER BY id LIMIT 1`;
  if (!cro) throw new Error('Seed CRO is missing');
  const [parent] = await db<{ id: string }[]>`
    INSERT INTO parents (name, phone, email) VALUES ('Question Parent', '+919000000011', 'questions@example.test') RETURNING id
  `;
  const [student] = await db<{ id: string }[]>`
    INSERT INTO students (name, parent_id, cro_id, trigger_type, trigger_key, status)
    VALUES ('Question Student', ${parent!.id}, ${cro.id}, 'TRIAL', ${`trial:question-${crypto.randomUUID()}`}, ${status})
    RETURNING id
  `;
  return student!.id;
}

async function getNext(studentId: string, key = getEnv().APP_API_KEY) {
  return app.inject({ method: 'GET', url: `/api/app/questions/next?student_id=${studentId}`, headers: { 'x-app-key': key } });
}

async function submitAnswer(studentId: string, questionKey: string, answer: unknown) {
  return app.inject({
    method: 'POST', url: '/api/app/questions/answer', headers: appHeaders,
    payload: { student_id: studentId, question_key: questionKey, answer },
  });
}

async function walk(studentId: string, path: { preparing: 'yes' | 'no'; interest: 'business' | 'art' | 'sports' | 'tech' }): Promise<string[]> {
  const shown: string[] = [];
  const begin = await getNext(studentId);
  expect(begin.statusCode).toBe(200);
  expect(begin.json().question.key).toBe('preparing_for_exam');
  shown.push('preparing_for_exam');
  let result = await submitAnswer(studentId, 'preparing_for_exam', path.preparing);
  expect(result.statusCode).toBe(200);
  if (path.preparing === 'yes') {
    expect(result.json().question.key).toBe('exam_name');
    shown.push('exam_name');
    result = await submitAnswer(studentId, 'exam_name', 'JEE');
    expect(result.json().question.key).toBe('exam_target_year');
    shown.push('exam_target_year');
    result = await submitAnswer(studentId, 'exam_target_year', 2028);
  }
  expect(result.json().question.key).toBe('interest_area');
  shown.push('interest_area');
  result = await submitAnswer(studentId, 'interest_area', path.interest);
  if (path.interest === 'business') {
    expect(result.json().question.key).toBe('business_stage');
    shown.push('business_stage');
    result = await submitAnswer(studentId, 'business_stage', 'exploring');
  }
  expect(result.json().question.key).toBe('daily_study_hours');
  shown.push('daily_study_hours');
  result = await submitAnswer(studentId, 'daily_study_hours', 2);
  expect(result.json().question.key).toBe('learning_style');
  shown.push('learning_style');
  result = await submitAnswer(studentId, 'learning_style', 'practice');
  expect(result.json().question.key).toBe('goals');
  shown.push('goals');
  result = await submitAnswer(studentId, 'goals', 'Build confidence');
  expect(result.statusCode).toBe(200);
  expect(result.json().done).toBe(true);
  expect(result.json().summary).toEqual(expect.arrayContaining([
    path.preparing === 'yes' ? expect.objectContaining({ id: 'exam-summary' }) : expect.objectContaining({ id: 'no-exam-summary' }),
  ]));
  return shown;
}

describe('Task 07 persisted question flow and APIs', () => {
  it.each([
    { preparing: 'yes' as const, interest: 'business' as const, hasExam: true, hasBusiness: true },
    { preparing: 'yes' as const, interest: 'art' as const, hasExam: true, hasBusiness: false },
    { preparing: 'no' as const, interest: 'business' as const, hasExam: false, hasBusiness: true },
    { preparing: 'no' as const, interest: 'sports' as const, hasExam: false, hasBusiness: false },
  ])('completes the $preparing/$interest route with a transition event and gated summary', async (path) => {
    const studentId = await createQuestionStudent();
    const shown = await walk(studentId, path);
    expect(shown.includes('exam_name')).toBe(path.hasExam);
    expect(shown.includes('exam_target_year')).toBe(path.hasExam);
    expect(shown.includes('business_stage')).toBe(path.hasBusiness);
    const [student] = await db<{ status: string; onboarded_at: Date; status_changed_at: Date }[]>`
      SELECT status, onboarded_at, status_changed_at FROM students WHERE id = ${studentId}
    `;
    expect(student?.status).toBe('ONBOARDED');
    expect(student?.onboarded_at).toBeInstanceOf(Date);
    expect(student?.status_changed_at).toEqual(student?.onboarded_at);
    const [event] = await db<{ event_type: string; from_status: string; to_status: string }[]>`
      SELECT event_type, from_status, to_status FROM onboarding_events
       WHERE student_id = ${studentId} AND event_type = 'QUESTIONS_COMPLETED'
    `;
    expect(event).toEqual({ event_type: 'QUESTIONS_COMPLETED', from_status: 'QUESTIONS_IN_PROGRESS', to_status: 'ONBOARDED' });
  });

  it('never returns or accepts an exam question after a no-exam answer, including crafted requests', async () => {
    const studentId = await createQuestionStudent();
    expect((await submitAnswer(studentId, 'preparing_for_exam', 'no')).statusCode).toBe(200);
    const next = await getNext(studentId);
    expect(next.json().question.key).toBe('interest_area');
    expect(next.json().blocks.map(({ id }: { id: string }) => id)).toContain('no-exam-pressure');
    expect((await submitAnswer(studentId, 'exam_name', 'JEE')).statusCode).toBe(409);
  });

  it('makes concurrent identical answers idempotent and rejects a different replay', async () => {
    const studentId = await createQuestionStudent();
    const responses = await Promise.all(Array.from({ length: 10 }, () => submitAnswer(studentId, 'preparing_for_exam', 'yes')));
    expect(responses.every(({ statusCode }) => statusCode === 200)).toBe(true);
    const [count] = await db<{ count: number }[]>`SELECT count(*)::int AS count FROM student_answers WHERE student_id = ${studentId}`;
    expect(count?.count).toBe(1);
    expect((await submitAnswer(studentId, 'preparing_for_exam', 'no')).statusCode).toBe(409);
  });

  it('uses admin rule edits on the next request while preserving already recorded facts', async () => {
    const studentId = await createQuestionStudent();
    expect((await submitAnswer(studentId, 'preparing_for_exam', 'yes')).statusCode).toBe(200);
    const treeResponse = await app.inject({ method: 'GET', url: '/api/admin/questions', headers: adminHeaders });
    expect(treeResponse.statusCode).toBe(200);
    const tree = treeResponse.json<{ questions: Record<string, unknown>[] }>().questions.map((question) => ({
      key: question.key, text: question.text, answer_type: question.answer_type, options: question.options,
      is_start: question.is_start, priority: question.priority, show_if: question.show_if,
      sets_facts: question.sets_facts, next_rules: question.next_rules,
      content_blocks: question.content_blocks, active: question.active,
    }));
    const start = tree.find((question) => question.key === 'preparing_for_exam')!;
    const [versionBefore] = await db<{ version: number }[]>`SELECT version FROM questions WHERE key='preparing_for_exam'`;
    start.sets_facts = { yes: { exam_prep: false }, no: { exam_prep: false } };
    start.next_rules = [
      { when: { fact: 'exam_prep', op: 'eq', value: true }, next: 'interest_area' },
      { when: { fact: 'exam_prep', op: 'eq', value: false }, next: 'interest_area' },
    ];
    const updated = await app.inject({ method: 'PUT', url: '/api/admin/questions', headers: adminHeaders, payload: { questions: tree } });
    expect(updated.statusCode).toBe(200);
    const [versionAfter] = await db<{ version: number }[]>`SELECT version FROM questions WHERE key='preparing_for_exam'`;
    expect(versionAfter?.version).toBe((versionBefore?.version ?? 0) + 1);
    const next = await getNext(studentId);
    expect(next.json().question.key).toBe('interest_area');
    expect(next.json().blocks.map(({ id }: { id: string }) => id)).not.toContain('no-exam-pressure');
    const [saved] = await db<{ facts_set: Record<string, unknown> }[]>`
      SELECT facts_set FROM student_answers WHERE student_id = ${studentId}
    `;
    expect(saved?.facts_set).toEqual({ exam_prep: true });
  });

  it('rejects invalid graphs and protects app/admin question APIs and stage state', async () => {
    expect((await getNext('00000000-0000-0000-0000-000000000000')).statusCode).toBe(404);
    expect((await getNext('00000000-0000-0000-0000-000000000000', 'bad')).statusCode).toBe(401);
    const pendingId = await createQuestionStudent('APP_INSTALL_PENDING');
    expect((await getNext(pendingId)).statusCode).toBe(409);
    expect((await submitAnswer(pendingId, 'preparing_for_exam', 'yes')).statusCode).toBe(409);
    expect((await app.inject({ method: 'GET', url: '/api/admin/questions' })).statusCode).toBe(401);

    const read = await app.inject({ method: 'GET', url: '/api/admin/questions', headers: adminHeaders });
    const tree = read.json<{ questions: Record<string, unknown>[] }>().questions.map((question) => ({
      key: question.key, text: question.text, answer_type: question.answer_type, options: question.options,
      is_start: question.is_start, priority: question.priority, show_if: question.show_if,
      sets_facts: question.sets_facts, next_rules: question.next_rules,
      content_blocks: question.content_blocks, active: question.active,
    }));
    const start = tree.find((question) => question.key === 'preparing_for_exam')!;
    start.next_rules = [{ default: 'unknown_target' }];
    const unknown = await app.inject({ method: 'PUT', url: '/api/admin/questions', headers: adminHeaders, payload: { questions: tree } });
    expect(unknown.statusCode).toBe(422);
    start.next_rules = [{ default: 'preparing_for_exam' }];
    const cycle = await app.inject({ method: 'PUT', url: '/api/admin/questions', headers: adminHeaders, payload: { questions: tree } });
    expect(cycle.statusCode).toBe(422);
  });
});

afterAll(async () => {
  await app.close();
});
