import { isDeepStrictEqual } from 'node:util';
import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getEnv } from '../config/env.js';
import { getDb, withTx, type Tx } from '../db/client.js';
import { applyTransition } from '../domain/state.js';
import {
  computeFacts, nextQuestion, personalizeText, summaryBlocks, validateAnswer, validateQuestionGraph,
  visibleBlocks,
} from '../domain/decision/index.js';
import { factsSetForAnswer, loadQuestions, loadStudentAnswers, readSummaryBlocks } from '../domain/decision/persistence.js';
import type { Condition, ContentBlock, DecisionQuestion, Facts } from '../domain/decision/types.js';
import { authorizeAppRequest } from './app.js';

export const conditionSchema: z.ZodType<Condition> = z.lazy(() => z.union([
  z.object({ all: z.array(conditionSchema) }).strict(),
  z.object({ any: z.array(conditionSchema) }).strict(),
  z.object({ not: conditionSchema }).strict(),
  z.object({
    fact: z.string().min(1),
    op: z.enum(['eq', 'neq', 'in', 'nin', 'exists', 'gt', 'lt']),
    value: z.unknown().optional(),
  }).strict(),
  z.object({}).strict(),
]));

const jsonValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.any()), z.record(z.string(), z.any())]);
const optionSchema = z.object({ value: jsonValueSchema, label: z.string().optional() }).strict();
const blockSchema: z.ZodType<ContentBlock> = z.object({
  id: z.string().min(1), text: z.string(), show_if: conditionSchema.default({}),
}).strict();
const nextRuleSchema = z.union([
  z.object({ when: conditionSchema, next: z.string().min(1) }).strict(),
  z.object({ default: z.string().min(1) }).strict(),
]);
export const questionSchema: z.ZodType<DecisionQuestion> = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]*$/),
  text: z.string().min(1),
  answer_type: z.enum(['SINGLE_CHOICE', 'MULTI_CHOICE', 'TEXT', 'NUMBER', 'BOOLEAN']),
  options: z.array(optionSchema).default([]),
  is_start: z.boolean().default(false),
  priority: z.number().int().default(100),
  show_if: conditionSchema.default({}),
  sets_facts: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
  next_rules: z.array(nextRuleSchema).default([]),
  content_blocks: z.array(blockSchema).default([]),
  active: z.boolean().default(true),
}).strict();
export const adminPutSchema = z.object({ questions: z.array(questionSchema).min(1).max(100) }).strict();
const studentQuerySchema = z.object({ student_id: z.string().uuid() }).strict();
const answerBodySchema = z.object({ student_id: z.string().uuid(), question_key: z.string().min(1), answer: z.unknown() }).strict();

function secureEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function asJson(value: unknown): Parameters<Tx['json']>[0] {
  return value as Parameters<Tx['json']>[0];
}

async function authorizeAdmin(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
  if (request.adminUser || request.adminAuthType === 'api_key') return true;
  const header = request.headers.authorization;
  const given = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
  if (given && secureEqual(given, getEnv().ADMIN_API_KEY)) return true;
  await reply.code(401).send({ error: 'unauthorized' });
  return false;
}

function publicQuestion(question: DecisionQuestion): Pick<DecisionQuestion, 'key' | 'text' | 'answer_type' | 'options'> {
  return { key: question.key, text: question.text, answer_type: question.answer_type, options: question.options ?? [] };
}

async function makeStepTx(tx: Tx, questions: DecisionQuestion[], studentId: string) {
  const answers = await loadStudentAnswers(tx, studentId);
  const selected = nextQuestion({ questions, answers, justAnswered: answers.at(-1)?.question_key });
  const facts: Facts = computeFacts(answers, new Map(questions.map((question) => [question.key, question])));
  if (selected.done) {
    const summary = summaryBlocks({ onboarding_summary_blocks: await readSummaryBlocks(tx) }, facts);
    return { done: true as const, summary: await personalizeText(summary, facts) };
  }
  const blocks = visibleBlocks(selected.question, facts);
  return {
    done: false as const,
    question: publicQuestion(selected.question),
    blocks: await personalizeText(blocks, facts),
  };
}

async function studentStatusTx(tx: Tx, studentId: string): Promise<string | null> {
  // Serialize an answerer's requests by student so unique-answer races resolve as idempotent replays.
  const [student] = await tx<{ status: string }[]>`SELECT status FROM students WHERE id = ${studentId} FOR UPDATE`;
  return student?.status ?? null;
}

export async function upsertQuestion(tx: Tx, question: DecisionQuestion): Promise<void> {
  await tx`
    INSERT INTO questions (key, text, answer_type, options, is_start, priority, show_if, sets_facts, next_rules, content_blocks, active)
    VALUES (
      ${question.key}, ${question.text}, ${question.answer_type}, ${tx.json(asJson(question.options ?? []))},
      ${question.is_start ?? false}, ${question.priority ?? 100}, ${tx.json(asJson(question.show_if ?? {}))},
      ${tx.json(asJson(question.sets_facts ?? {}))}, ${tx.json(asJson(question.next_rules ?? []))},
      ${tx.json(asJson(question.content_blocks ?? []))}, ${question.active ?? true}
    )
    ON CONFLICT (key) DO UPDATE SET
      text = EXCLUDED.text, answer_type = EXCLUDED.answer_type, options = EXCLUDED.options,
      is_start = EXCLUDED.is_start, priority = EXCLUDED.priority, show_if = EXCLUDED.show_if,
      sets_facts = EXCLUDED.sets_facts, next_rules = EXCLUDED.next_rules,
      content_blocks = EXCLUDED.content_blocks, active = EXCLUDED.active,
      version = questions.version + 1, updated_at = virtual_now()
  `;
}

export function registerQuestionRoutes(app: FastifyInstance): void {
  app.get('/api/app/questions/next', async (request, reply) => {
    if (!await authorizeAppRequest(request, reply)) return;
    const parsed = studentQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid question query', issues: parsed.error.issues });
    try {
      const result = await withTx(async (tx) => {
        const status = await studentStatusTx(tx, parsed.data.student_id);
        if (status === null) return { code: 404, body: { error: 'student not found' } };
        if (status !== 'QUESTIONS_IN_PROGRESS') return { code: 409, body: { error: 'student is not answering questions' } };
        const questions = await loadQuestions(tx);
        return { code: 200, body: await makeStepTx(tx, questions, parsed.data.student_id) };
      });
      return reply.code(result.code).send(result.body);
    } catch (error) {
      request.log.error({ err: error }, 'Next question lookup failed');
      return reply.code(500).send({ error: 'question lookup failed' });
    }
  });

  app.post('/api/app/questions/answer', async (request, reply) => {
    if (!await authorizeAppRequest(request, reply)) return;
    const parsed = answerBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid answer', issues: parsed.error.issues });
    try {
      const result = await withTx(async (tx) => {
        const { student_id: studentId, question_key: questionKey, answer } = parsed.data;
        const status = await studentStatusTx(tx, studentId);
        if (status === null) return { code: 404, body: { error: 'student not found' } };
        const questions = await loadQuestions(tx);
        const question = questions.find(({ key }) => key === questionKey);
        if (!question || question.active === false) return { code: 409, body: { error: 'question is not currently eligible' } };

        const [existing] = await tx<{ answer: unknown }[]>`
          SELECT stored.answer FROM student_answers AS stored
            JOIN questions AS q ON q.id = stored.question_id
           WHERE stored.student_id = ${studentId} AND q.key = ${questionKey}
        `;
        if (existing) {
          if (!isDeepStrictEqual(existing.answer, answer)) return { code: 409, body: { error: 'question was answered differently already' } };
          if (status !== 'QUESTIONS_IN_PROGRESS' && status !== 'ONBOARDED') {
            return { code: 409, body: { error: 'student is not answering questions' } };
          }
          return { code: 200, body: await makeStepTx(tx, questions, studentId) };
        }
        if (status !== 'QUESTIONS_IN_PROGRESS') return { code: 409, body: { error: 'student is not answering questions' } };

        const answers = await loadStudentAnswers(tx, studentId);
        const expected = nextQuestion({ questions, answers, justAnswered: answers.at(-1)?.question_key });
        if (expected.done || expected.question.key !== questionKey) {
          return { code: 409, body: { error: 'question is not currently eligible' } };
        }
        const validity = validateAnswer(question, answer);
        if (!validity.valid) return { code: 400, body: { error: validity.reason } };

        const [questionRow] = await tx<{ id: string }[]>`SELECT id FROM questions WHERE key = ${questionKey}`;
        if (!questionRow) throw new Error(`Question disappeared during answer: ${questionKey}`);
        const factsSet = factsSetForAnswer(question, answer);
        const [inserted] = await tx<{ id: string }[]>`
          INSERT INTO student_answers (student_id, question_id, answer, facts_set)
          VALUES (${studentId}, ${questionRow.id}, ${tx.json(asJson(answer))}, ${tx.json(asJson(factsSet))})
          ON CONFLICT (student_id, question_id) DO NOTHING
          RETURNING id
        `;
        if (!inserted) {
          const [raced] = await tx<{ answer: unknown }[]>`
            SELECT answer FROM student_answers WHERE student_id = ${studentId} AND question_id = ${questionRow.id}
          `;
          if (!raced || !isDeepStrictEqual(raced.answer, answer)) {
            return { code: 409, body: { error: 'question was answered differently already' } };
          }
        }

        const body = await makeStepTx(tx, questions, studentId);
        if (body.done) {
          const transition = await applyTransition(tx, studentId, 'QUESTIONS_COMPLETED', 'student:app');
          if (!transition.applied) return { code: 409, body: { error: 'student is not answering questions' } };
          await tx`UPDATE students SET onboarded_at = COALESCE(onboarded_at, virtual_now()), updated_at = virtual_now() WHERE id = ${studentId}`;
        }
        return { code: 200, body };
      });
      return reply.code(result.code).send(result.body);
    } catch (error) {
      request.log.error({ err: error }, 'Answer submission failed');
      return reply.code(500).send({ error: 'answer submission failed' });
    }
  });

  app.get('/api/admin/questions', async (request, reply) => {
    if (!await authorizeAdmin(request, reply)) return;
    try {
      const questions = await loadQuestions(getDb());
      return reply.code(200).send({ questions });
    } catch (error) {
      request.log.error({ err: error }, 'Question tree read failed');
      return reply.code(500).send({ error: 'question tree read failed' });
    }
  });

  app.put('/api/admin/questions', async (request, reply) => {
    if (!await authorizeAdmin(request, reply)) return;
    const parsed = adminPutSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid question tree', issues: parsed.error.issues });
    const graph = validateQuestionGraph(parsed.data.questions);
    if (graph.errors.length) return reply.code(422).send({ error: 'invalid question graph', ...graph });
    try {
      const questions = parsed.data.questions;
      await withTx(async (tx) => {
        for (const question of questions) await upsertQuestion(tx, question);
        await tx`
          UPDATE questions SET active = FALSE, version = version + 1, updated_at = virtual_now()
           WHERE NOT (key = ANY(${tx.array(questions.map(({ key }) => key))}::text[])) AND active = TRUE
        `;
      });
      return reply.code(200).send({ updated: questions.length, warnings: graph.warnings });
    } catch (error) {
      request.log.error({ err: error }, 'Question tree update failed');
      return reply.code(500).send({ error: 'question tree update failed' });
    }
  });
}
