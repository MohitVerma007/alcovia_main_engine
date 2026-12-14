import type { Sql, Tx } from '../../db/client.js';
import type { DecisionAnswer, DecisionQuestion, QuestionLookup } from './types.js';

export type DecisionQuery = Sql | Tx;

interface StoredQuestion extends DecisionQuestion {
  id: string;
  version: number;
  updated_at: Date;
}

export async function loadQuestions(q: DecisionQuery): Promise<StoredQuestion[]> {
  return q<StoredQuestion[]>`
    SELECT id, key, text, answer_type, options, is_start, priority, show_if, sets_facts,
           next_rules, content_blocks, active, version, updated_at
      FROM questions
     ORDER BY priority, key
  `;
}

interface StoredAnswer {
  question_key: string;
  answer: unknown;
  facts_set: Record<string, unknown>;
}

export async function loadStudentAnswers(q: DecisionQuery, studentId: string): Promise<DecisionAnswer[]> {
  const rows = await q<StoredAnswer[]>`
    SELECT question.key AS question_key, answer.answer, answer.facts_set
      FROM student_answers AS answer
      JOIN questions AS question ON question.id = answer.question_id
     WHERE answer.student_id = ${studentId}
     ORDER BY answer.answer_order
  `;
  return rows.map(({ question_key, answer, facts_set }) => ({ question_key, answer, facts_set }));
}

export function factsSetForAnswer(question: DecisionQuestion, value: unknown): Record<string, unknown> {
  const mappings = question.sets_facts ?? {};
  const values = question.answer_type === 'MULTI_CHOICE' && Array.isArray(value) ? value : [value];
  const facts: Record<string, unknown> = {};
  for (const selected of values) {
    const provided = mappings[String(selected)];
    if (provided) Object.assign(facts, provided);
  }
  return facts;
}

export async function readSummaryBlocks(q: DecisionQuery): Promise<unknown[]> {
  const [row] = await q<{ value: unknown }[]>`
    SELECT value FROM automation_configs WHERE key = 'onboarding_summary_blocks'
  `;
  if (Array.isArray(row?.value)) return row.value;
  if (typeof row?.value === 'string') {
    try {
      const parsed: unknown = JSON.parse(row.value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function questionLookup(questions: readonly DecisionQuestion[]): QuestionLookup {
  return new Map(questions.map((question) => [question.key, question]));
}
