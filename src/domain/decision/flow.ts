import { evaluateCondition } from './conditions.js';
import { computeFacts } from './facts.js';
import type { DecisionAnswer, DecisionQuestion, Facts, QuestionLookup } from './types.js';
import { asQuestionMap, getQuestion } from './types.js';

export type NextQuestionResult = { done: true } | { done: false; question: DecisionQuestion };

export function nextQuestion(input: {
  questions: readonly DecisionQuestion[];
  answers: readonly DecisionAnswer[];
  justAnswered?: string | DecisionQuestion;
}): NextQuestionResult {
  const { questions, answers } = input;
  const byKey = asQuestionMap(questions);
  const facts = computeFacts(answers, byKey);
  const answered = new Set(answers.map(({ question_key }) => question_key));
  const pool = questions.filter((question) => question.active !== false
    && !answered.has(question.key)
    && evaluateCondition(question.show_if ?? {}, facts));
  if (!pool.length) return { done: true };

  const justAnsweredQuestion = typeof input.justAnswered === 'string'
    ? getQuestion(byKey, input.justAnswered)
    : input.justAnswered;
  if (justAnsweredQuestion?.next_rules?.length) {
    for (const rule of justAnsweredQuestion.next_rules) {
      if ('default' in rule) {
        const candidate = pool.find((question) => question.key === rule.default);
        if (candidate) return { done: false, question: candidate };
        continue;
      }
      if (!evaluateCondition(rule.when, facts)) continue;
      const candidate = pool.find((question) => question.key === rule.next);
      // A hidden or already answered target is skipped, allowing later rules to match.
      if (candidate) return { done: false, question: candidate };
    }
  }

  if (answers.length === 0) {
    const start = pool.find((question) => question.is_start === true);
    if (start) return { done: false, question: start };
  }
  const candidate = [...pool].sort((left, right) =>
    (left.priority ?? 100) - (right.priority ?? 100) || left.key.localeCompare(right.key))[0];
  return candidate ? { done: false, question: candidate } : { done: true };
}

export function currentFacts(answers: readonly DecisionAnswer[], questions: QuestionLookup): Facts {
  return computeFacts(answers, questions);
}
