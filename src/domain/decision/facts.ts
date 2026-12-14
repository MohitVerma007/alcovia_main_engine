import type { DecisionAnswer, Facts, QuestionLookup } from './types.js';
import { getQuestion } from './types.js';

/** Later answers override prior facts; multiselect facts merge in the selected value order. */
export function computeFacts(answers: readonly DecisionAnswer[], questionsById: QuestionLookup): Facts {
  const facts: Facts = {};
  for (const answer of answers) {
    const question = getQuestion(questionsById, answer.question_key);
    if (!question) continue;
    if (answer.facts_set) {
      Object.assign(facts, answer.facts_set);
      continue;
    }
    const mappings = question.sets_facts ?? {};
    const values = question.answer_type === 'MULTI_CHOICE'
      ? Array.isArray(answer.answer) ? answer.answer : []
      : [answer.answer];
    for (const value of values) {
      const key = String(value);
      const suppliedFacts = mappings[key];
      if (suppliedFacts) Object.assign(facts, suppliedFacts);
    }
  }
  return facts;
}
